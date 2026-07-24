/*
 * 手绘 · 建筑线稿 — 透视 + 光影 + AI 实时解说
 * -----------------------------------------
 *
 * 分层画板:
 *   pg        → 永久层（建筑/窗户/透视线/注解）
 *   shadowPg  → 阴影层（单独清除，不影响其他）
 *
 * 工具:
 *   ⊞ 透视 — 手动画透视线（灭点为你的手指）
 *   ◇ 建筑 — 捏合放置，透视自动缩放
 *   ▣ 窗户 — 捏合贴在建筑上
 *   ☀ 光影 — 手为光源，自动生成建筑阴影与排线
 */

// ═══════════════════════════════════════════════════
//  配置
// ═══════════════════════════════════════════════════

const CONFIG = {
  apiKey: 'sk-6dcc3ecdf3144ffbb4ddb6aa6faa3ec0',
  apiEndpoint: 'https://api.deepseek.com/chat/completions',
  model: 'deepseek-chat',
};

// ═══════════════════════════════════════════════════
//  状态
// ═══════════════════════════════════════════════════

let hands = null, camera = null;
let latestLandmarks = [], handActive = false;
let tool = 'perspective';

// 分层画板
let pg;        // 永久层
let shadowPg;   // 阴影层

// 透视
const persp = { vanishX: 0, vanishY: 0, locked: false };
let lastPerspDraw = 0;

// 元素
let elements = [], nextId = 0;

// 注解
let annotating = false;
let annotateCooldown = 0;
let pendingAnnotation = null;

const IDX = { WRIST: 0, THUMB: 4, INDEX: 8, MIDDLE: 12, RING: 16, PINKY: 20 };

const statusEl  = document.getElementById('status');
const startBtn  = document.getElementById('start-btn');
const clearBtn  = document.getElementById('clear');
const toolBtns  = document.querySelectorAll('[data-tool]');

toolBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    toolBtns.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    tool = btn.dataset.tool;
  });
});

function setStatus(msg, sub) {
  const statusMsg = statusEl.querySelector('.msg');
  const statusSub = statusEl.querySelector('.sub');
  statusMsg.textContent = msg;
  if (sub !== undefined) statusSub.textContent = sub;
}

// ═══════════════════════════════════════════════════
//  p5
// ═══════════════════════════════════════════════════

function setup() {
  const cnv = createCanvas(windowWidth, windowHeight);
  cnv.id('main');
  cnv.parent(document.body);
  cnv.style('position', 'fixed');
  cnv.style('top', '0');
  cnv.style('left', '0');
  cnv.style('z-index', '1');

  // 永久层 — 背景/建筑/透视/注解
  pg = createGraphics(width, height);
  pg.colorMode(RGB); pg.strokeCap(ROUND); pg.strokeJoin(ROUND);
  pg.background(255);
  pg.textFont('Courier New');

  // 阴影层 — 单独清除
  shadowPg = createGraphics(width, height);
  shadowPg.colorMode(RGB);
  shadowPg.background(255, 0);  // 全透明

  background(255);
  noCursor();

  persp.vanishX = width / 2;
  persp.vanishY = height * 0.35;

  pg.stroke(0, 18); pg.strokeWeight(0.5);
  pg.line(0, persp.vanishY, width, persp.vanishY);
  pg.stroke(0, 30); pg.strokeWeight(1);
  pg.line(0, height - 80, width, height - 80);

  clearBtn.addEventListener('click', () => {
    // 清空永久层
    pg.background(255);
    pg.stroke(0, 18); pg.strokeWeight(0.5);
    pg.line(0, persp.vanishY, width, persp.vanishY);
    pg.stroke(0, 30); pg.strokeWeight(1);
    pg.line(0, height - 80, width, height - 80);
    // 清空阴影
    shadowPg.background(255, 0);
    elements = [];
    pendingAnnotation = null;
  });

  startBtn.addEventListener('click', initCamera);
}

function draw() {
  if (annotateCooldown > 0) annotateCooldown -= 16;

  // 先画永久层，再画阴影层（阴影需在最上层才能可见）
  image(pg, 0, 0);
  image(shadowPg, 0, 0);

  if (!handActive || latestLandmarks.length === 0) {
    fill(0, 12); noStroke(); textAlign(CENTER, BOTTOM); textSize(10);
    text('伸手 · 透视线 · 建筑 · 窗户 · 光影 · AI 注解', width/2, height - 20);
    return;
  }

  const hand = latestLandmarks[0];
  const ix = hand[IDX.INDEX].x * width;
  const iy = hand[IDX.INDEX].y * height;
  const pinchD = dist(hand[IDX.THUMB].x, hand[IDX.THUMB].y, hand[IDX.INDEX].x, hand[IDX.INDEX].y);
  const pinched = pinchD < 0.055;
  const spread = dist(hand[IDX.INDEX].x, hand[IDX.INDEX].y, hand[IDX.PINKY].x, hand[IDX.PINKY].y);

  if (spread > 0.2) drawPerspLive(ix, iy);

  if (tool === 'perspective') perspTool(ix, iy, pinched);
  else if (tool === 'building')   bldgTool(ix, iy, pinched);
  else if (tool === 'window')     winTool(ix, iy, pinched);
  else if (tool === 'shadow')     shadowTool(ix, iy, pinched);

  if (pendingAnnotation && !annotating && annotateCooldown <= 0) {
    fireAnnotation(pendingAnnotation);
    pendingAnnotation = null;
  }

  drawCursor(ix, iy, pinched);
  drawSkeleton(hand);
  statusEl.classList.add('done');

  push(); fill(0, 35); noStroke(); textSize(10); textAlign(LEFT, TOP);
  const n = { perspective: '⊞ 透视', building: '◇ 建筑', window: '▣ 窗户', shadow: '☀ 光影' };
  text(`${n[tool]||tool} · ${elements.length} 元素`, 14, 14);
  pop();
}

// ═══════════════════════════════════════════════════
//  ⊞ 透视
// ═══════════════════════════════════════════════════

function perspTool(ix, iy, pinched) {
  if (pinchTrigger(pinched)) {
    persp.locked = !persp.locked;
    if (persp.locked) { persp.vanishX = ix; persp.vanishY = iy; }
  }
  if (!persp.locked) { persp.vanishX = ix; persp.vanishY = iy; }

  const now = millis();
  if (now - lastPerspDraw > 80) {
    lastPerspDraw = now;
    const vx = persp.vanishX, vy = persp.vanishY;
    const dx = ix - vx, dy = iy - vy;
    if (abs(dy) > 5) {
      pg.stroke(0, 28); pg.strokeWeight(0.6);
      pg.line(vx, vy, vx + dx * (height - vy) / dy, height);
    }
  }

  // 预览
  push(); const vx = persp.vanishX, vy = persp.vanishY;
  for (let i = -8; i <= 8; i++) { stroke(0, 18-abs(i)); strokeWeight(0.5); line(vx, vy, vx+i*30+(i%2)*10, height); }
  for (let i = 1; i <= 6; i++) { const yy = vy+(height-vy)*pow(i/6,1.3); stroke(0,12); strokeWeight(0.3); line(vx-i*22*2, yy, vx+i*22*2, yy); }
  stroke(0, persp.locked?80:50); strokeWeight(1.2); line(vx-20,vy,vx+20,vy); line(vx,vy-20,vx,vy+20);
  noStroke(); fill(0, persp.locked?80:40); textSize(9); textAlign(CENTER,TOP);
  text(persp.locked?'灭点(锁定)':'灭点', vx, vy+24);
  pop();
}

// ═══════════════════════════════════════════════════
//  ◇ 建筑
// ═══════════════════════════════════════════════════

function bldgTool(x, y, pinched) {
  if (!pinchTrigger(pinched)) return;
  const el = placeBuilding(x, y);
  if (el) queueAnnotation(el);
}

function pScale(x, y) {
  const d = dist(x, y, persp.vanishX, persp.vanishY);
  const maxD = dist(0, height, persp.vanishX, persp.vanishY);
  const s = constrain(map(d, 0, maxD, 0.15, 1.0), 0.2, 1.0);
  const dx = x - persp.vanishX;
  return { scale: s, skew: map(abs(dx), 0, width/2, 0.0, 0.15) * (dx>0?1:-1) };
}

function placeBuilding(x, y) {
  const ps = pScale(x, y);
  const w = random(25, 140) * ps.scale;
  const h = random(60, 350) * ps.scale;
  const id = nextId++;
  const el = { id, type: 'building', x, y, w, h, topOff: ps.skew * h };
  drawBldg(el);
  elements.push(el);
  return el;
}

function drawBldg(el) {
  const { x, y, w, h, topOff } = el;
  pg.stroke(0); pg.noFill();
  pg.strokeWeight(1.8);
  pg.beginShape();
  pg.vertex(x-w/2, y); pg.vertex(x-w/2+topOff, y-h);
  pg.vertex(x+w/2+topOff, y-h); pg.vertex(x+w/2, y);
  pg.endShape(CLOSE);

  const rh = h*0.08;
  pg.strokeWeight(1.4);
  pg.beginShape();
  pg.vertex(x-w/2+topOff, y-h); pg.vertex(x-w/2+topOff+w*0.15, y-h-rh);
  pg.vertex(x+w/2+topOff-w*0.15, y-h-rh); pg.vertex(x+w/2+topOff, y-h);
  pg.endShape(CLOSE);

  pg.strokeWeight(0.3);
  for (let i=0;i<5;i++){const t=i/5; pg.line(x-w/2+topOff+w*0.15*t,y-h-rh*(1-t),x+w/2+topOff-w*0.15*(1-t),y-h-rh*t);}
  pg.strokeWeight(0.5); pg.line(x, y-h, x, y-h-rh);
  pg.strokeWeight(0.6);
  const segs = floor(h/40);
  for (let i=1;i<=segs;i++){const sy=y-h+(h/(segs+1))*i; pg.line(x-w/2+topOff*(i/segs)+3,sy,x+w/2+topOff*(i/segs)-3,sy);}

  // 窗户
  pg.strokeWeight(0.5);
  const cols = floor(w/18), rows = floor(h/25);
  for (let r=0;r<rows;r++) for(let c=0;c<cols;c++){
    if (random()>0.7) continue;
    const wx=x-w/2+(w/(cols+1))*(c+1)+(topOff/rows)*r*0.3;
    const wy=y-h+(h/(rows+1))*(r+1);
    const ws=min(w/cols*0.5,14);
    pg.strokeWeight(0.6); pg.rect(wx-ws/2,wy,ws,ws*1.2);
    pg.arc(wx,wy,ws,ws*0.6,PI,0);
    pg.strokeWeight(0.3); pg.line(wx,wy,wx,wy+ws*1.2); pg.line(wx-ws/2,wy+ws*0.6,wx+ws/2,wy+ws*0.6);
  }

  if (w>60) { pg.strokeWeight(0.4); pg.stroke(0,40); for(let i=1;i<=3;i++){const yy=y-h*(i/4); pg.line(x-w/2+topOff*(i/4)+2,yy,x+w/2+topOff*(i/4)-2,yy);} }
}

// ═══════════════════════════════════════════════════
//  ▣ 窗户
// ═══════════════════════════════════════════════════

function winTool(x, y, pinched) {
  if (!pinchTrigger(pinched)) return;
  const el = placeWindow(x, y);
  if (el) queueAnnotation(el);
}

function placeWindow(x, y) {
  const nb = nearestBldg(x, y);
  if (!nb || x<nb.x-nb.w/2 || x>nb.x+nb.w/2 || y>nb.y || y<nb.y-nb.h) return null;
  const sz = random(10,20);
  const id = nextId++;
  const el = { id, type:'window', x, y, sz, parentId: nb.id };
  pg.stroke(0); pg.strokeWeight(1); pg.noFill();
  pg.rect(x-sz/2, y, sz, sz*1.15);
  pg.arc(x, y, sz, sz*0.65, PI, 0);
  pg.strokeWeight(0.4); pg.line(x,y,x,y+sz*1.15); pg.line(x-sz/2,y+sz*0.57,x+sz/2,y+sz*0.57);
  elements.push(el);
  return el;
}

function nearestBldg(x,y){let b=null,bd=100;for(const e of elements){if(e.type!=='building')continue;const d=dist(x,y,e.x,e.y-e.h/2);if(d<bd){bd=d;b=e;}}return b;}

// ═══════════════════════════════════════════════════
//  ☀ 光影 — 画在 shadowPg，捏合只清 shadowPg
// ═══════════════════════════════════════════════════

function shadowTool(ix, iy, pinched) {
  if (pinchTrigger(pinched)) {
    shadowPg.background(255, 0);  // 只清阴影层
    return;
  }
  if (elements.length===0) return;
  if (frameCount%2!==0) return;

  for (const e of elements) {
    if (e.type!=='building') continue;
    const cx=e.x, cy=e.y-e.h/2;
    const angle = atan2(cy-iy, cx-ix);
    const isRight = abs(sin(angle-PI/4))>0.5;
    const ha = isRight ? -PI/4 : PI/4;
    const spacing = max(5, map(dist(ix,iy,cx,cy),0,height,6,18));
    const xS = isRight ? e.x : e.x-e.w/2;
    const xE = isRight ? e.x+e.w/2 : e.x;
    for (let yy=e.y-e.h+3; yy<e.y; yy+=spacing)
      for (let xx=xS; xx<xE; xx+=spacing*0.5) {
        const fade = constrain(map(dist(ix,iy,xx,yy),0,height,1.0,0.25),0.25,1.0);
        shadowPg.stroke(0, 50*fade); shadowPg.strokeWeight(0.5);
        const len=spacing*0.6;
        shadowPg.line(xx-cos(ha)*len/2, yy-sin(ha)*len/2, xx+cos(ha)*len/2, yy+sin(ha)*len/2);
      }
    const sl = map(dist(ix,iy,e.x,e.y),0,height,15,120);
    const pa = atan2(e.y-iy, e.x-ix);
    shadowPg.stroke(0,30); shadowPg.strokeWeight(0.6);
    shadowPg.line(e.x, e.y, e.x+cos(pa)*sl, e.y+sin(pa)*sl*0.4);
  }
}

// ═══════════════════════════════════════════════════
//  🧠 AI 注解 — 画在 pg 永久层
// ═══════════════════════════════════════════════════

function queueAnnotation(el) {
  if (annotating) { pendingAnnotation = el; return; }
  if (annotateCooldown > 0) { pendingAnnotation = el; return; }
  fireAnnotation(el);
}

async function fireAnnotation(el) {
  if (annotating) return;
  annotating = true;

  try {
    const ctx = {
      newElement: { id: el.id, type: el.type },
      total: elements.length,
    };
    if (el.type === 'building') {
      ctx.newElement.x = round(el.x); ctx.newElement.y = round(el.y - el.h);
      ctx.newElement.w = round(el.w); ctx.newElement.h = round(el.h);
    } else {
      ctx.newElement.x = round(el.x); ctx.newElement.y = round(el.y);
    }

    const res = await fetch(CONFIG.apiEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${CONFIG.apiKey}` },
      body: JSON.stringify({
        model: CONFIG.model,
        messages: [
          { role: 'system', content: `You are a poet wandering through an architectural sketch.

Rules:
- one line of English poetry or aphorism (≤ 35 chars)
- never repeat a phrase
- never start with This/A/The
- quote or improvise
- no explanation, no attribution, no punctuation

aspect: poem | thought | moment

JSON: {"text":"...", "aspect":"poem|thought|moment"}` },
          { role: 'user', content: JSON.stringify(ctx) },
        ],
        temperature: 1.0,
        max_tokens: 128,
      }),
    });

    if (!res.ok) { annotating = false; return; }
    const data = await res.json();
    const content = data.choices?.[0]?.message?.content || '';

    let result = null;
    try { result = JSON.parse(content); }
    catch(e) { const m = content.match(/\{[\s\S]*?\}/); if(m) try { result = JSON.parse(m[0]); } catch(e2){} }

    if (result?.text) {
      const tx = el.x;
      const ty = el.type === 'building' ? el.y - el.h/2 - 20 : el.y - 20;
      const angle = (el.id % 4) * HALF_PI + 0.3;
      const lx = constrain(tx + cos(angle) * 55, 50, width - 50);
      const ly = constrain(ty + sin(angle) * 55, 25, height - 25);

      pg.stroke(0, 35); pg.strokeWeight(0.4);
      pg.line(tx, ty, lx, ly);
      pg.noStroke(); pg.fill(0, 30);
      pg.circle(tx, ty, 3);

      if (result.aspect) {
        pg.fill(0, 30); pg.noStroke();
        pg.textSize(6); pg.textAlign(LEFT, BOTTOM);
        pg.text(result.aspect, lx + 3, ly - 2);
      }

      pg.fill(0, 65); pg.noStroke();
      pg.textSize(9); pg.textAlign(LEFT, TOP);
      pg.text(result.text, lx + 3, ly + 4);
    }
  } catch(err) { console.warn(err); }
  finally {
    annotating = false;
    annotateCooldown = 3000;
    if (pendingAnnotation) {
      const n = pendingAnnotation;
      pendingAnnotation = null;
      setTimeout(() => fireAnnotation(n), 600);
    }
  }
}

// ── 透视预览 ──
function drawPerspLive(cx, cy) {
  push();
  for (let i=-7;i<=7;i++){stroke(0,14-abs(i));strokeWeight(0.4);line(cx,cy,cx+i*30+(i%2)*10,height);}
  for(let i=1;i<=5;i++){const yy=cy+(height-cy)*pow(i/5,1.3);stroke(0,10);strokeWeight(0.3);line(cx-i*22*2,yy,cx+i*22*2,yy);}
  pop();
}

// ═══════════════════════════════════════════════════
//  光标 + 骨架
// ═══════════════════════════════════════════════════

function drawCursor(ix,iy,pinched){
  push();const p=4*sin(frameCount*0.06);noFill();
  for(let i=3;i>=0;i--){stroke(0,map(i,0,3,80,8));strokeWeight(2-i*0.4);circle(ix,iy,(20+i*8+p)*2);}
  noStroke();fill(0,230);circle(ix,iy,8);
  stroke(0,210);strokeWeight(2.5);const arm=18;
  line(ix-arm,iy,ix+arm,iy);line(ix,iy-arm,ix,iy+arm);
  stroke(0,90);strokeWeight(1);const tk=4;
  line(ix-arm-tk,iy-tk,ix-arm-tk,iy+tk);line(ix+arm+tk,iy-tk,ix+arm+tk,iy+tk);
  line(ix-tk,iy-arm-tk,ix+tk,iy-arm-tk);line(ix-tk,iy+arm+tk,ix+tk,iy+arm+tk);
  if(pinched){stroke(0,130);strokeWeight(1);noFill();circle(ix,iy,42);}
  fill(0,80);noStroke();textSize(10);textAlign(LEFT,CENTER);
  const ls={building:'透视建筑',window:'窗户',perspective:'手动透视线',shadow:'光影排线'};
  text('✦ '+(ls[tool]||'')+(pinched?' 🤏':''),ix+26,iy);
  pop();
}

function drawSkeleton(hand){
  const l=[[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[0,9],[9,10],[10,11],[11,12],[0,13],[13,14],[14,15],[15,16],[0,17],[17,18],[18,19],[19,20],[5,9],[9,13],[13,17]];
  push();stroke(0,12);strokeWeight(0.4);noFill();
  for(const[i,j]of l)line(hand[i].x*width,hand[i].y*height,hand[j].x*width,hand[j].y*height);
  noStroke();fill(0,18);
  for(const t of[IDX.INDEX,IDX.MIDDLE,IDX.RING,IDX.PINKY,IDX.THUMB])circle(hand[t].x*width,hand[t].y*height,3);
  pop();
}

let wasPinched=false;
function pinchTrigger(isP){if(isP&&!wasPinched){wasPinched=true;return true;}if(!isP)wasPinched=false;return false;}

// ═══════════════════════════════════════════════════
//  摄像头
// ═══════════════════════════════════════════════════

function initCamera() {
  startBtn.classList.add('hidden');
  setStatus('启动摄像头…', '请允许摄像头权限');

  hands = new Hands({
    locateFile: f => `https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/${f}`,
  });
  hands.setOptions({ maxNumHands:1, modelComplexity:1, minDetectionConfidence:0.7, minTrackingConfidence:0.6 });
  hands.onResults(r=>{
    handActive=!!(r.multiHandLandmarks?.length);
    if(handActive) {
      latestLandmarks = r.multiHandLandmarks.map(hand =>
        hand.map(lm => ({...lm, x: 1 - lm.x}))
      );
    }
  });

  const v=document.getElementById('cam');
  camera=new Camera(v,{onFrame:async()=>{if(hands&&v.readyState>=2)await hands.send({image:v});},width:640,height:480});

  camera.start().then(()=>{
    setStatus('🖐 伸手','捏合操作 · AI 自动题诗');
    setTimeout(()=>{if(handActive)statusEl.classList.add('done');},4000);
  }).catch(()=>{setStatus('⚠️ 摄像头失败','检查权限后刷新');startBtn.textContent='重试';startBtn.classList.remove('hidden');});
}

function windowResized(){
  resizeCanvas(width,height);
  const oldP=pg; pg=createGraphics(width,height); pg.colorMode(RGB); pg.strokeCap(ROUND); pg.strokeJoin(ROUND); pg.textFont('Courier New'); pg.background(255);
  const oldS=shadowPg; shadowPg=createGraphics(width,height); shadowPg.colorMode(RGB); shadowPg.background(255,0);
  pg.stroke(0,18); pg.strokeWeight(0.5); pg.line(0,persp.vanishY,width,persp.vanishY);
  pg.stroke(0,30); pg.strokeWeight(1); pg.line(0,height-80,width,height-80);
  if(oldP){pg.image(oldP,0,0);oldP.remove();}
  if(oldS){shadowPg.image(oldS,0,0);oldS.remove();}
}
