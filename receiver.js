const element = id => document.getElementById(id);
const audio = element("audio");
const receiver = cast.framework.CastReceiverContext.getInstance();
const player = receiver.getPlayerManager();
player.setMediaElement(audio);
// Android TV can stall inside Cast's media pipeline on sub-five-second clips.
// Keep the same breaks in the queue, but play their decoded samples locally.
const bufferedCues = /DeviceType\/AndroidTV\b/i.test(navigator.userAgent) && typeof AudioContext === "function";
let cueGeneration = 0;
let soundContext;
let activeSound;
const soundBuffers = new Map();
function stopSound() {
  cueGeneration++;
  if (activeSound) {
    activeSound.voice?.stop();
    activeSound.source.stop();
  }
}
async function waitForLastGroove(generation) {
  // Cast may ask for the post-roll before the last bars have played.
  const src = audio.currentSrc;
  while (generation === cueGeneration && src && audio.currentSrc === src &&
         !audio.ended && Number.isFinite(audio.duration) &&
         audio.duration - audio.currentTime > 0.04) {
    // At handoff some receivers release the music element before firing ended.
    if (audio.paused && player.getPlayerState() !== "PAUSED") break;
    await new Promise(resolve => setTimeout(resolve, 35));
  }
}
async function playBufferedCue(clip) {
  if (!bufferedCues && !clip.customData?.dj) return clip;
  const generation = cueGeneration;
  try {
    if (clip.id === "run-out") await waitForLastGroove(generation);
    if (generation !== cueGeneration) return null;
    soundContext ||= new AudioContext();
    // A suspended receiver or failed fetch must not hold a LOAD open forever.
    let timeout;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Cue preparation timed out")), 4000);
    });
    if (!soundBuffers.has(clip.contentId)) {
      soundBuffers.set(clip.contentId, fetch(clip.contentId).then(response => {
        if (!response.ok) throw new Error("Cue unavailable");
        return response.arrayBuffer();
      }).then(bytes => soundContext.decodeAudioData(bytes)).catch(error => {
        soundBuffers.delete(clip.contentId);
        throw error;
      }));
    }
    const dj = clip.customData?.dj;
    const voicePromise = dj && fetch(dj).then(response => {
      if (!response.ok) throw new Error("DJ clip unavailable");
      return response.arrayBuffer();
    }).then(bytes => soundContext.decodeAudioData(bytes)).catch(() => null);
    let voiceBuffer;
    let buffer;
    try {
      [buffer,,voiceBuffer] = await Promise.race([
        Promise.all([soundBuffers.get(clip.contentId),soundContext.resume(), voicePromise]), deadline
      ]);
    } finally { clearTimeout(timeout); }
    if (generation !== cueGeneration) return null;
    const source = soundContext.createBufferSource();
    source.buffer = buffer;
    const voice = voiceBuffer && voiceBuffer.duration <= 12 ? soundContext.createBufferSource() : null;
    if (voice) voice.buffer = voiceBuffer;
    const offset = voice ? Math.max(0, voiceBuffer.duration + .5 - 3.47) : 0;
    const gain = soundContext.createGain();
    const syncVolume = () => { gain.gain.value = audio.muted ? 0 : audio.volume; };
    syncVolume();
    audio.addEventListener("volumechange", syncVolume);
    if (voice) {
      const changerGain = soundContext.createGain();
      changerGain.gain.value = .36;
      source.connect(changerGain).connect(gain);
      voice.connect(gain);
    } else source.connect(gain);
    gain.connect(soundContext.destination);
    const name = clip.id === "lead-in" ? "intro" : "outro";
    beginCue(name);
    const start = soundContext.currentTime + .025;
    const sound = {source, voice, offset, start};
    activeSound = sound;
    await new Promise(resolve => {
      const timer = setTimeout(() => { source.stop(); resolve(); }, (offset + buffer.duration)*1000 + 500);
      source.onended = () => { clearTimeout(timer); resolve(); };
      source.start(start + offset);
      if (voice) {
        voice.start(start + Math.max(0, 3.47 - voiceBuffer.duration - .5));
        source.stop(start + offset + Math.min(buffer.duration, 3.68));
      }
    });
    audio.removeEventListener("volumechange", syncVolume);
    voice?.disconnect();
    source.disconnect();
    gain.disconnect();
    if (activeSound === sound) {
      activeSound = null;
      if (generation === cueGeneration) await soundContext.suspend();
    }
    if (generation === cueGeneration) finishCue(clip.id);
    return null;
  } catch {
    return generation === cueGeneration ? clip : null;
  }
}
if (typeof AudioContext === "function" && player.getBreakManager?.()?.setBreakClipLoadInterceptor) {
  player.getBreakManager().setBreakClipLoadInterceptor(playBufferedCue);
  player.setMessageInterceptor(cast.framework.messages.MessageType.STOP, request => {
    stopSound();
    resetCinema();
    endSleeveFlight();
    hideLeaningSleeve(true);
    return request;
  });
}
// Put the two short records on Cast's media timeline so the TV routes them
// through the same selected output as the music, even with Bluetooth speakers.
function addCue(media, name, position) {
  const clip = new cast.framework.messages.BreakClip(name);
  clip.title = name === "lead-in" ? "Jukebox record changer" : "Run-out groove";
  clip.contentType = "audio/mpeg";
  clip.contentId = new URL(name === "lead-in" ? (hasOutgoing ? "vinyl-intro-v52.mp3" : "vinyl-intro-v52-arrival.mp3") : "vinyl-outro-v9.mp3", location.href).href;
  clip.contentUrl = clip.contentId;
  if (name === "lead-in" && hasOutgoing) {
    const dj = media.customData?.djClip;
    if (dj && dj === new URL("shoutout", new URL(media.contentId, location.href)).href)
      clip.customData = {dj};
  }
  media.breakClips.push(clip);
  media.breaks.push(new cast.framework.messages.Break("vinyl-" + name, [name], position));
}
player.setMessageInterceptor(cast.framework.messages.MessageType.LOAD, request => {
  const media = request.media;
  if (!media) return request;
  hideDedication();
  pendingDedication = request.currentTime > 0 ? null : media;
  resetBeatLighting(media);
  stopSound();
  endSleeveFlight();
  extractedArrival = false;
  partyFinished = false;
  element("welcome").hidden = true;
  setInvite(media.customData?.partyInvite, media);
  if (!(request.currentTime > 0)) {
    captureNextSleeve(media);
    prepareChange(media.contentId);
  } else {
    hideLeaningSleeve();
    clearExchange();
    pendingTrack = media.contentId;
    stage = "music";
  }
  media.breaks = [];
  media.breakClips = [];
  if (!(request.currentTime > 0)) addCue(media, "lead-in", 0);
  addCue(media, "run-out", -1);
  return request;
});
player.addEventListener(cast.framework.events.EventType.BREAK_CLIP_STARTED, event => {
  if (event.breakClipId === "run-out") beginCue("outro");
  if (event.breakClipId === "lead-in") beginCue("intro");
});
player.addEventListener(cast.framework.events.EventType.BREAK_CLIP_ENDED, event => finishCue(event.breakClipId));
function finishCue(id) {
  if (id === "run-out" && stage === "outro") {
    stage = "parked";
    if (inviteQr && !hasUpcoming && (!encoreBallot || encoreBallot.finished)) {
      partyFinished = true;
      showInvite();
    }
  }
  if (id === "lead-in" && stage === "intro") {
    if (!titlesReleased) advanceDeckSequence();
    clearExchange();
    stage = "landed";
    showInvite();
  }
}
let cover = element("cover");
// Older senders supply only the starting angle.
const innerGrooveAngles = {dj:39.3, modern:36.1, classic:39.8, kids:37.2};
const outerGrooveAngles = {dj:16.1, modern:11.4, classic:16.1, kids:12.4};
let deckAngle = outerGrooveAngles.dj;
let endAngle = innerGrooveAngles.dj;
let layoutRevision = 0;
const kidsFinishes = ["green", "red", "blue", "yellow"];
let deckRight = false;
let songOnSide = 1;
let nextDeckLayout;
function paintKidsFinish(index) {
  const name = kidsFinishes[index];
  const file = name === "blue" ? "kids" : "kids-" + name;
  element("plate").setAttribute("href", "decks-" + file + ".webp");
  document.body.dataset.finish = name;
  document.getElementById("rooms").style.setProperty("--enamel",
    {green:"#167158",red:"#a22c39",blue:"#215ca2",yellow:"#d4a624"}[name]);
}
// The waterfront and stationary beads are painted once. Only the glass moves.
let livingRoomEnabled = false, cueLayout, fireplaceEnabled, clubEnabled = true, arcadeEnabled = true;
function applyRooms(data) {
  livingRoomEnabled = data.livingRoom === true;
  fireplaceEnabled = data.fireplace;
  clubEnabled = data.nightclub !== false;
  arcadeEnabled = data.arcade !== false;
  syncLivingRoom();
}
let rainyWindow;
// The hearth paints only its small firebox. Keep the deck's animation independent.
let hearth;
function createHearth() {
  const panel = element("firebox"), c = panel.getContext("2d");
  if (!c) return null;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const w = panel.width, h = panel.height;
  const pixels = c.createImageData(w,h), rgb = pixels.data;
  let seed = 924;
  const random = () => (seed = Math.imul(seed,1664525)+1013904223 >>> 0) / 4294967296;
  const field = Float32Array.from({length:65536}, random);
  function noise(x,y) {
    const i=Math.floor(x), j=Math.floor(y), a=x-i,b=y-j;
    const top=(j&255)<<8, bottom=((j+1)&255)<<8, left=i&255,right=(i+1)&255;
    return (field[top+left]*(1-a)+field[top+right]*a)*(1-b)
      +(field[bottom+left]*(1-a)+field[bottom+right]*a)*b;
  }
  // Coordinates relative to the photographed grate. The diagonal front log
  // occludes the base of the fire, except for two gaps in the coals.
  const clamp = v=>Math.max(0,Math.min(1,v));
  const lip=Float32Array.from({length:w},(_,x)=>{
    const u=x/w;
    return .80-.23*(u-.18)+.012*noise(x*.25,1)+.14*clamp((u-.72)*25);
  });
  const light=element("firelight");
  let last=-1000;
  return function paintFire(now) {
    if (document.hidden || !element("welcome").hidden || now-last<(bufferedCues?80:50) || (still.matches && last>=0)) return;
    last=now;
    const t=now*.001, warmth=.25+.48*noise(t*3,40)+.26*noise(t*11,70);
    for(let y=0;y<h;y++){
      const v=y/h, rise=v*4+t*3.1;
      const wind=(noise(rise*.7,t*.9)-.5)*.24;
      for(let x=0;x<w;x++){
        const u=x/w, height=lip[x]-v;
        const k=(y*w+x)*4;
        const gap=clamp(1-Math.abs(u-.48)*11)+clamp(1-Math.abs(u-.72)*16);
        const mask=clamp(height*150+1)+gap*.42*clamp(1-Math.abs(v-.822)*14);
        if(mask<=0){rgb[k+3]=0;continue;}
        const curl=(noise(u*6,rise)-.5)*.12+(noise(u*14,rise*2.7)-.5)*.043;
        const a=u+wind*Math.max(0,height)+curl;
        const fuel=clamp(1-Math.abs(a-.48)*2.65);
        const plume=noise(a*10,rise*.52)*.56+noise(a*19,rise*1.25)*.32+noise(a*41,rise*3)*.14;
        const edge=clamp(Math.min(u,1-u)*10)*clamp(v*10);
        const heat=(plume-.3)*.93+fuel*.31-Math.max(0,height)*1.13+.14*(warmth-.55);
        const intensity=clamp(heat*4.8)*edge*clamp(fuel*4)*clamp(mask);
        rgb[k]=255;
        rgb[k+1]=65+heat*460;
        rgb[k+2]=Math.max(0,heat-.33)*530;
        rgb[k+3]=255*intensity;
      }
    }
    c.putImageData(pixels,0,0);
    light.style.opacity=warmth.toFixed(2);
  };
}
// A small, independent pixel display. Only draw while the arcade is visible.
let arcadeScreen;
function createArcadeScreen() {
  const panel=element("arcadeGame"), c=panel.getContext("2d");
  if (!c) return null;
  const still=matchMedia("(prefers-reduced-motion: reduce)");
  const stars=Array.from({length:42},(_,i)=>[i*37%96,(i*i*13+17)%72,1+i%3]);
  const ship=["0001000","0012100","0012100","1013101","1123211","1233321","1002001"];
  const note=["001111","001001","001001","001011","011011","110000","110000"];
  function sprite(shape,x,y,tint) {
    const ink=["",tint,"#fffde4","#153477"];
    for(let j=0;j<shape.length;j++)for(let i=0;i<shape[j].length;i++){
      const n=+shape[j][i];
      if(n){c.fillStyle=ink[n];c.fillRect(x+2*i,y+2*j,2,2)}
    }
  }
  let last=-Infinity,finish="",clock=0,accent;
  return function draw(now,playing) {
    const name=document.body.dataset.finish;
    if(document.hidden || !element("welcome").hidden) {last=-Infinity;return}
    const moving=playing&&!still.matches;
    if(name===finish && ((!moving&&last!==-Infinity)||now-last<(bufferedCues?100:66)))return;
    if(name!==finish){
      finish=name;accent=getComputedStyle(document.body).getPropertyValue("--coin").trim()||"#18ffa3";
    }
    if(moving&&Number.isFinite(last))clock+=Math.min(110,now-last)/1000;
    last=now;
    c.fillStyle="#040722";c.fillRect(0,0,96,72);
    for(const [x,y,z] of stars){
      c.fillStyle=["","#30408a","#809ffe","#f2faff"][z];
      c.fillRect(x,(y+clock*z*12)%72|0,1+(z===3),1);
    }
    // A little rocket follows a falling melody, catching a note every two seconds.
    const n=Math.floor(clock/2), f=clock/2-n;
    const lane=i=>Math.round(47+29*Math.sin(i*2.19+.23));
    const target=lane(n+1),ease=Math.min(1,f*1.35);
    const x=Math.round(lane(n)+(target-lane(n))*ease*ease*(3-2*ease));
    if(f<.84)sprite(note,target-6,Math.round(-12+f*62),accent);
    else {
      c.fillStyle=accent;
      for(let i=0;i<12;i++){
        const a=i*Math.PI/6,r=(f-.84)*142;
        c.fillRect(Math.round(target+r*Math.cos(a)),Math.round(44+r*Math.sin(a)),2,2);
      }
    }
    c.fillStyle="#ff7233";c.fillRect(x-2,60,4,4+Math.round(2*Math.sin(clock*25)));
    sprite(ship,x-7,47,accent);
    c.fillStyle="#04011629";for(let i=0;i<72;i+=3)c.fillRect(0,i,96,1);
  };
}
function syncLivingRoom() {
  const arcade = arcadeEnabled && document.body.dataset.deck === "kids";
  document.body.classList.toggle("arcade",arcade);
  if (arcade && !arcadeScreen) arcadeScreen=createArcadeScreen();
  document.body.classList.toggle("nightclub",clubEnabled && document.body.dataset.deck === "dj");
  const fireside = (fireplaceEnabled ?? livingRoomEnabled) && document.body.dataset.deck === "classic";
  if (fireside && !hearth) {
    try { hearth = createHearth(); } catch { hearth = null; }
  }
  document.body.classList.toggle("fireside", fireside && !!hearth);
  const active = livingRoomEnabled && document.body.dataset.deck === "modern";
  if (active && !rainyWindow) {
    try { rainyWindow = createRainyWindow(); }
    catch { livingRoomEnabled = false; }
  }
  document.body.classList.toggle("rainyNight", active && !!rainyWindow);
}
function createRainyWindow() {
  const city = element("skyline"), glass = element("glass");
  const ctx = city.getContext("2d"), rain = glass.getContext("2d");
  if (!ctx || !rain) return null;
  let seed = 794;
  const rand = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296;
  const gradient = (top,bottom,colors) => {
    const g = ctx.createLinearGradient(0,top,0,bottom);
    colors.forEach((c,i) => g.addColorStop(i/(colors.length-1),c));
    return g;
  };
  function rect(x,y,w,h,fill) {
    ctx.fillStyle = fill; ctx.fillRect(x,y,w,h);
  }
  function glow(c,x,y,r,color,alpha) {
    const g = c.createRadialGradient(x,y,0,x,y,r);
    g.addColorStop(0,color); g.addColorStop(1,color+"00");
    c.globalAlpha = alpha; c.fillStyle = g; c.fillRect(x-r,y-r,r*2,r*2); c.globalAlpha=1;
  }
  const palette = ["#ff9142","#ffd38e","#ffca75","#7aeaff","#ff663f","#baf7ff"];
  const lights = [];
  function lamp(x,y,r,color) {
    glow(ctx,x,y,r*5,color,.23);
    glow(ctx,x,y,r*1.6,color,.9);
    rect(x-r*.44,y-r*.38,r*.88,r*.76,"#fff4d6");
    if (rand()<.13) lights.push({x,y,r,color});
  }
  rect(0,0,960,1080,gradient(0,660,["#050d23","#172d50","#36587a","#974e5d","#fab174"]));
  glow(ctx,760,495,425,"#ff9956",.33);
  for(let i=0;i<60;i++){
    ctx.save();ctx.translate(rand()*960,rand()*415);ctx.scale(3.2,.65);
    glow(ctx,0,0,45+rand()*120,"#0d162d",.17);ctx.restore();
  }
  // Layered silhouettes, stepped rooflines, lit apartments and rooftop beacons.
  for(let layer=0;layer<3;layer++){
    const step=[5,8,12][layer],base=590+layer*42;
    for(let x=-20;x<960;){
      const w=Math.round((3+rand()*6)*step);
      const h=35+rand()*125+Math.pow(rand(),5)*230;
      const y=base-h;
      const color=["#39415b","#182942","#0b1629"][layer];
      rect(x,y,w,h+1,color);
      rect(x,y,w*.2,h,"#070f2366");
      if(rand()<.7) rect(x+w*.16,y-step,w*.61,step,color);
      if(h>230){
        rect(x+w*.57,y-52,2,52,color);
        lamp(x+w*.57,y-52,3,"#ff392c");
      }
      for(let j=y+6;j<base-4;j+=step){
        const warm=rand()>.42;
        for(let i=x+4;i<x+w-step*.5;i+=step*.8){
          if(rand()<.56)continue;
          ctx.globalAlpha=.12+rand()*.65;
          rect(i,j,step*.41,step*.31,warm?"#ffc482":"#9cdfef");
        }
      }
      ctx.globalAlpha=1;
      x+=w+rand()*5;
    }
  }
  rect(0,672,960,408,gradient(672,1030,["#233351","#0b1c34","#090f20"]));
  for(let i=0;i<126;i++){
    const x=rand()*960, r=1+rand()*4, c=palette[Math.floor(rand()*6)];
    lamp(x,658+rand()*15,r,c);
    const depth=40+rand()*290;
    for(let j=0;j<depth;j+=2+rand()*6){
      ctx.globalAlpha=(1-j/depth)*rand()*.58;
      rect(x+(rand()-.6)*(j*.15+9),678+j,rand()*(r*2+j*.065),1+rand()*2,c);
    }
    ctx.globalAlpha=1;
  }
  // Defocused near-bank lights.
  for(let i=0;i<58;i++){
    const x=rand()*960,y=800+rand()*183,r=2+rand()**3*16,c=palette[Math.floor(rand()*6)];
    glow(ctx,x,y,r*3,c,.35);ctx.globalAlpha=.62;
    ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);ctx.fillStyle=c;ctx.fill();ctx.globalAlpha=1;
  }
  // Focus the lens on the rain, leaving a soft city beyond the glass.
  ctx.filter="blur(1.7px)";
  ctx.drawImage(city,0,0);
  ctx.filter="none";
  const bead=document.createElement("canvas");
  bead.width=28;bead.height=36;
  const pen=bead.getContext("2d");
  const lens=pen.createRadialGradient(13,11,1,14,18,14);
  ["#08183222","#0307179c","#80caff77","#defbffd9","#0a0c16b0"].forEach((v,i)=>lens.addColorStop(i*.25,v));
  pen.fillStyle=lens;pen.beginPath();pen.ellipse(14,18,12,15,0,0,Math.PI*2);pen.fill();
  pen.fillStyle="#eefaff";pen.beginPath();pen.ellipse(10,9,3,1.5,-.7,0,Math.PI*2);pen.fill();
  for(let i=0;i<2550;i++){
    const r=1+rand()**4*9;
    ctx.globalAlpha=.16+rand()*.51;
    ctx.drawImage(bead,rand()*960,rand()*1080,r,r*1.26);
  }
  ctx.globalAlpha=1;
  const reduced=matchMedia("(prefers-reduced-motion: reduce)");
  const lite=typeof bufferedCues!=="undefined" && bufferedCues;
  const drops=Array.from({length:lite?23:46},()=>({
    x:rand()*960,y:rand()*1080,r:8+rand()*11,s:rand()*6.28,trail:[],speed:42+rand()*124
  }));
  rain.setTransform(glass.width/960,0,0,glass.height/1080,0,0);
  let last=0;
  return function paint(now) {
    if(reduced.matches || document.hidden || !element("welcome").hidden || now-last<(lite?80:40)) return;
    const dt=Math.min(.12,(now-last)/1000);last=now;
    rain.clearRect(0,0,960,1080);
    for(const light of lights){
      glow(rain,light.x,light.y,light.r*5,light.color,.31+.29*Math.sin(now*.0018+light.x));
    }
    for(const d of drops){
      const pulse=Math.sin(now*.0024+d.s)+.38*Math.sin(now*.008+d.x);
      const dy=d.speed*dt*(.14+Math.max(0,pulse)*1.36);
      d.y+=dy;
      d.x+=Math.sin(d.y*.09+d.s)*dy*.095;
      if(d.y>1095){d.y=-15;d.x=rand()*960;d.trail.length=0}
      if(!d.trail.length || d.y-d.trail[0].y>3.5) d.trail.unshift({x:d.x,y:d.y});
      if(d.trail.length>17)d.trail.pop();
      if(d.trail.length>1){
        const sheen=rain.createLinearGradient(0,d.trail[d.trail.length-1].y,0,d.y);
        sheen.addColorStop(0,"#a8dcff00");sheen.addColorStop(.68,"#aadfff97");sheen.addColorStop(1,"#e8fcffed");
        rain.beginPath();rain.moveTo(d.x,d.y);
        for(const pt of d.trail)rain.lineTo(pt.x,pt.y);
        rain.strokeStyle=sheen;rain.lineWidth=d.r*.27;rain.stroke();
      }
      rain.drawImage(bead,d.x-d.r*.5,d.y-d.r*.7,d.r,d.r*(1.35+dy*.028));
    }
  };
}

function paintRoom(slug) {
  syncLivingRoom();
  document.querySelectorAll("#rooms .room").forEach(room => {
    const lit = room.dataset.style === slug;
    if (lit) room.classList.toggle("mirrored", document.body.classList.contains("deckRight"));
    room.classList.toggle("lit", lit);
  });
}
function setDeck(layout) {
  if (!["dj", "modern", "classic", "kids"].includes(layout.slug)) return;
  cueLayout = layout;
  const changed = document.body.dataset.deck !== layout.slug;
  if (changed) {
    songOnSide = 1;
    nextDeckLayout = undefined;
  }
  if (layout.slug === "kids") paintKidsFinish(songOnSide-1);
  document.body.dataset.deck = layout.slug;
  if (layout.slug === "modern" || layout.slug === "classic") {
    deckRight = layout.slug === "classic";
    document.body.classList.toggle("deckRight", deckRight);
  }
  paintRoom(layout.slug);
  element("chassis").setAttribute("clip-path","url(#cut-"+layout.slug+")");
  if (changed && layout.slug !== "kids") element("plate").setAttribute("href", "decks-" + layout.slug + ".webp");
  if (changed) element("stylus").setAttribute("href", "arms-" + layout.slug + ".png");
  element("disc").setAttribute("transform",
    `translate(${layout.cx} ${layout.cy}) scale(${layout.rx / 95} ${layout.ry / 95}) translate(-105 -110)`);
  element("mat").setAttribute("transform", element("disc").getAttribute("transform"));
  element("pivot").setAttribute("transform",
    `translate(${layout.pivotX} ${layout.pivotY}) scale(${layout.armScale})`);
  if (sleeveFlight) sleeveFlight.matrix = null;
  deckAngle = outerGrooveAngles[layout.slug];
  endAngle = layout.endAngle ?? innerGrooveAngles[layout.slug];
}
let displayedTrack;
async function readDeck(media) {
  const revision = ++layoutRevision;
  if (media?.customData?.turntable) {
    setDeck(media.customData.turntable);
    return;
  }
  try {
    const response = await fetch("turntable.json", {cache: "no-store"});
    if (response.ok) {
      const layout = await response.json();
      if (revision === layoutRevision) setDeck(layout);
    }
  } catch (error) { console.warn("Turntable unavailable", error); }
}
receiver.addCustomMessageListener("urn:x-cast:local.mp3android.turntable", event => {
  ++layoutRevision;
  nextDeckLayout = undefined;
  setDeck(typeof event.data === "string" ? JSON.parse(event.data) : event.data);
});
readDeck();
let lastRecord;
let stage = "music";
let lastArmAngle = deckAngle;
let lastPaintedArm;
let flightDistance = 650;
let titlesReleased = true;
let departureAngle = deckAngle;
// Keep both SVG images mounted. Re-creating an outgoing image can request
// artwork again after the sender has already retired that track's URL.
let record = element("record");
let spare = record.cloneNode(true);
spare.removeAttribute("id");
spare.querySelectorAll("[id]").forEach(node => node.removeAttribute("id"));
element("outgoing").appendChild(spare);
spare.setAttribute("opacity", "0");
let pendingTrack;
let hasOutgoing = false;
let lastCueMetrics;
let cueMetrics;
let cueTime = 0;
let cueSample = 0;
let cueSampleAt = 0;
function visualCueTime(now) {
  if (activeSound) return Math.max(0, soundContext.currentTime - activeSound.start - activeSound.offset);
  // Prefer the cue's own media clock when CAF exposes it on our audio element.
  const file = stage === "intro" ? "vinyl-intro-v52" : "vinyl-outro-v9";
  const sample = player.getBreakClipCurrentTimeSec() || 0;
  if (audio.currentSrc.includes(file) && audio.readyState >= 2 && Math.abs(audio.currentTime-sample) <= .35) {
    return Math.max(cueTime, audio.currentTime);
  }
  if (sample !== cueSample) {
    cueSample = sample;
    cueSampleAt = now;
  }
  // Some receivers expose quantised Cast times. Bridge short gaps only after
  // playback advances; a stalled receiver must not finish the exchange early.
  const playing = sample > 0 && player.getPlayerState() === "PLAYING";
  const bridge = playing ? Math.min(.25, (now-cueSampleAt)/1000) : 0;
  return Math.max(cueTime, sample + bridge);
}
const pendingStrips = [];
const recentApprovalIds = new Set();
let approvalStartTimer;
let approvalQrReturnTimer;
let approvalQrFlight;
const approvalDisplayMs = 10000;
const approvalQrQuietMs = 30000;
const approvalEnterMs = 1150;
const approvalExitMs = 900;
function scheduleApproval() {
  const strip = element("approvalStrip");
  if (!strip.hidden || !pendingStrips.length) return;
  clearTimeout(approvalStartTimer);
  // Give queue layout, sleeve updates and cover decoding a head start.
  approvalStartTimer = setTimeout(() => {
    approvalStartTimer = undefined;
    presentApproval();
  }, 240);
}
function flyApproval(strip, departing = false) {
  const mirror = element("mirrorFixture");
  const ball = mirror.getBoundingClientRect();
  const origin = ball.width && getComputedStyle(mirror).visibility === "visible"
    ? ball : element("brand").getBoundingClientRect();
  const target = strip.getBoundingClientRect();
  const x = origin.left + origin.width / 2 - target.left - target.width / 2;
  const y = origin.top + origin.height / 2 - target.top - target.height / 2;
  const tilt = Math.sign(-x) * 9;
  // Sample a single curve so the compositor never has to pause at a waypoint.
  const keyframes = Array.from({length: 17}, (_, index) => {
    const t = index / 16;
    const u = 1 - t;
    const originWeight = u * u * u;
    const firstWeight = 3 * u * u * t;
    const secondWeight = 3 * u * t * t;
    const left = x * (originWeight + .92 * firstWeight + .45 * secondWeight);
    const top = y * (originWeight + .66 * firstWeight + .17 * secondWeight);
    return {
      transform:`translate3d(${left}px,${top}px,0) rotate(${tilt * u * u}deg) scale(${.11 + .89 * t})`,
      opacity:Math.min(t / .34, 1)
    };
  });
  return strip.animate(keyframes, {
    duration:departing ? approvalExitMs : approvalEnterMs,
    direction:departing ? "reverse" : "normal",
    easing:"cubic-bezier(.36,.15,.22,1)",
    fill:departing ? "both" : "backwards"
  });
}

function stopApprovalQrFlight() {
  approvalQrFlight?.cancel();
  approvalQrFlight = undefined;
  element("invite").classList.remove("qrReturning");
}

function returnApprovalQr() {
  const invite = element("invite");
  const qr = element("inviteQr");
  const visible = !invite.hidden && !qr.hidden && getComputedStyle(invite).visibility === "visible";
  const motion = visible && invite.animate && !document.body.classList.contains("partyFinished") &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const from = motion ? qr.getBoundingClientRect() : null;
  document.body.classList.remove("approvalQrDocked");
  if (!from?.width) return;

  // Anchor the flight to the QR image so its square stays aligned as the panel grows.
  const to = qr.getBoundingClientRect();
  if (!to.width) return;
  const panel = invite.getBoundingClientRect();
  const scale = from.width / to.width;
  const x = from.left - to.left + (to.left - panel.left) * (1 - scale);
  const y = from.top - to.top + (to.top - panel.top) * (1 - scale);
  const restingTransform = getComputedStyle(invite).transform;
  const base = restingTransform === "none" ? "" : restingTransform;
  const frames = Array.from({length: 13}, (_, index) => {
    const progress = index / 12;
    const remaining = 1 - progress;
    const arc = Math.sin(progress * Math.PI) * window.innerHeight * .045;
    return {
      transformOrigin:"0 0",
      transform:`translate3d(${x * remaining}px,${y * remaining - arc}px,0) ${base} scale(${1 + (scale - 1) * remaining})`
    };
  });
  invite.classList.add("qrReturning");
  const flight = invite.animate(frames, {
    duration:1050, easing:"cubic-bezier(.36,.15,.22,1)", fill:"backwards"
  });
  approvalQrFlight = flight;
  flight.addEventListener("finish", () => {
    if (approvalQrFlight === flight) stopApprovalQrFlight();
  }, {once:true});
}

function presentApproval() {
  const strip = element("approvalStrip");
  const pick = pendingStrips.shift();
  if (!pick) return;
  element("approvedSong").textContent = [pick.title, pick.artist].filter(Boolean).join(" · ");
  element("approvedGuest").textContent = pick.guest ? "Requested by " + pick.guest : "Guest request approved";
  const footer = element("stationFooter");
  const motion = strip.animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  footer.classList.add("approvalActive");
  stopApprovalQrFlight();
  document.body.classList.add("approvalQrDocked");
  clearTimeout(approvalQrReturnTimer);
  strip.classList.add("preparing");
  strip.hidden = false;
  // Let the QR disappear and paint the centred strip before moving it.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (motion) flyApproval(strip);
    approvalQrReturnTimer = setTimeout(returnApprovalQr, approvalQrQuietMs);
    strip.classList.remove("preparing");
    let departure;
    if (motion) setTimeout(() => {
      departure = flyApproval(strip, true);
    }, approvalDisplayMs - approvalExitMs);
    setTimeout(() => {
      strip.hidden = true;
      departure?.cancel();
      footer.classList.remove("approvalActive");
      scheduleApproval();
    }, approvalDisplayMs);
  }));
}
receiver.addCustomMessageListener("urn:x-cast:local.mp3android.approval", event => {
  let pick;
  try { pick = typeof event.data === "string" ? JSON.parse(event.data) : event.data; } catch { return; }
  if (!pick || typeof pick.id !== "string" || !pick.id || typeof pick.title !== "string" ||
      !pick.title.trim() || recentApprovalIds.has(pick.id)) return;
  recentApprovalIds.add(pick.id);
  if (recentApprovalIds.size > 200) recentApprovalIds.delete(recentApprovalIds.values().next().value);
  pendingStrips.push(pick);
  if (document.body.classList.contains("approvalQrDocked")) clearTimeout(approvalQrReturnTimer);
  scheduleApproval();
});
function beginCue(name) {
  if (name === "outro") { pendingDedication = null; hideDedication(); }
  lastCueFrame = undefined;
  cueMetrics = {name, intervals:0, totalMs:0, longestMs:0, over50ms:0};
  cueTime = cueSample = 0;
  cueSampleAt = performance.now();
  stage = name;
  crowdLoveEffect?.cancel();
}
let crowdLoveEffect;
let crowdLoveUntil = 0;
receiver.addCustomMessageListener("urn:x-cast:local.mp3android.love", event => {
  let trackId;
  try { trackId = (typeof event.data === "string" ? JSON.parse(event.data) : event.data)?.trackId; } catch { return; }
  const media = player.getMediaInformation();
  const now = performance.now();
  if (!trackId || trackId !== media?.customData?.loveId || stage !== "music"
      || now < crowdLoveUntil || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const glow = element("crowdLoveGlow");
  crowdLoveUntil = now + 2400;
  crowdLoveEffect = glow.animate([
    {opacity:0}, {opacity:.85, offset:.26}, {opacity:.85, offset:.39}, {opacity:0}
  ], {duration:2300, easing:"ease-in-out"});
});

function placeArmBehindDisc(behind) {
  const deck = element("deck"), pivot = element("pivot"), disc = element("disc");
  if (behind && pivot.nextElementSibling !== disc) deck.insertBefore(pivot, disc);
  if (!behind && deck.lastElementChild !== pivot) deck.appendChild(pivot);
}
let sleeveFlight;
let extractedArrival = false;
const leaningSleeve = element("leaningSleeve");
const leaningArt = leaningSleeve.firstElementChild;
const flightShadow = element("flightShadow");
let leaningSong;
let leaningUrl;
let nextSleeveMode = "nearEnd";
const nextSleeveChoices = ["off", "nearEnd", "always"];
function hideLeaningSleeve(immediate = false) {
  leaningSong = undefined;
  leaningSleeve.classList.remove("visible");
  if (immediate) leaningSleeve.classList.add("inFlight");
}
function updateLeaningSleeve() {
  // Retain the outgoing sleeve during run-out and until its flight takes over.
  if (stage !== "music") return;
  const row = element("queueList").firstElementChild;
  const remaining = audio.duration - audio.currentTime;
  const showNow = nextSleeveMode === "always" || Number.isFinite(remaining) && remaining <= 20;
  // Some TVs release the music element before reporting the run-out break.
  // Keep the already propped sleeve through that handoff.
  const holding = leaningSong !== undefined && leaningSong === row?.dataset.song &&
    (showNow || audio.ended || audio.readyState < 2);
  const visible = nextSleeveMode !== "off" && row && !partyFinished && (holding || audio.readyState >= 2 &&
    showNow && !/vinyl-(intro|outro)-v/.test(audio.currentSrc));
  if (!visible) {
    if (leaningSong !== undefined) hideLeaningSleeve();
    return;
  }
  const url = row.querySelector(".sleeve img")?.getAttribute("src");
  if (leaningSong === row.dataset.song && leaningUrl === url) return;
  leaningSong = row.dataset.song;
  if (leaningUrl !== url) {
    leaningUrl = url;
    leaningArt.textContent = "";
    if (url) {
      const image = new Image();
      image.alt = "";
      image.onerror = () => image.remove();
      image.src = url;
      leaningArt.appendChild(image);
    }
  }
  leaningSleeve.classList.remove("inFlight");
  leaningSleeve.classList.add("visible");
}

window.addEventListener("resize", () => {
  if (sleeveFlight) sleeveFlight.matrix = null;
});
function endSleeveFlight() {
  if (!sleeveFlight) return;
  sleeveFlight.source.style.visibility = "";
  sleeveFlight.copy?.remove();
  flightShadow.setAttribute("opacity", "0");
  sleeveFlight = null;
}
function captureNextSleeve(media) {
  if (!lastRecord || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    hideLeaningSleeve(true);
    return;
  }
  const winningSleeve = media.customData?.encoreId && media.customData.encoreId === encoreBallot?.id
    ? element("encoreBallot").querySelector(".encore-winner .sleeve") : null;
  let source = winningSleeve;
  let fromDeck = false;
  if (!source) {
    const row = element("queueList").firstElementChild;
    const [title,artist,guest] = row ? JSON.parse(row.dataset.song) : [];
    if (!title || title !== media.metadata?.title || (artist || "") !== (media.metadata?.artist || "") ||
        (guest || "") !== (media.customData?.guestName || "")) {
      hideLeaningSleeve(true);
      return;
    }
    fromDeck = nextSleeveMode !== "off" && leaningSong === row.dataset.song && !document.body.classList.contains("controlsOpen");
    source = fromDeck ? leaningArt : row.querySelector(".sleeve");
  }
  if (!fromDeck) hideLeaningSleeve(true);
  const rect = source.getBoundingClientRect();
  if (!rect.width || !rect.height) { hideLeaningSleeve(true); return; }
  if (fromDeck) {
    extractedArrival = true;
    sleeveFlight = {source,rect,fromDeck,towardDeck:deckRight ? 1 : -1};
    return;
  }
  const copy = source.cloneNode(true);
  copy.classList.add("flyingSleeve");
  copy.setAttribute("aria-hidden","true");
  copy.style.visibility = "hidden";
  document.body.appendChild(copy);
  sleeveFlight = {source,copy,rect,fromDeck};
}

function anchorSleeveFlight() {
  if (!sleeveFlight) return;
  const {source,fromDeck} = sleeveFlight;
  if (fromDeck) return;
  const rect = source.getBoundingClientRect();
  if (rect.width && rect.height) sleeveFlight.rect = rect;
  source.style.visibility = "hidden";
}
function drawExtractedRecord(flight, matrix, t) {
  const {rect,towardDeck} = flight;
  const extract = ease((t-1.45)/.53);
  const travel = ease((t-1.98)/.63);
  const startX = rect.left + rect.width * (.5 + towardDeck*.42*extract);
  const startY = rect.top + rect.height * (.55-.86*extract);
  const x = ((startX-matrix.e)/matrix.a)*(1-travel) + 105*travel;
  const y = ((startY-matrix.f)/matrix.d)*(1-travel) + 110*travel;
  const scale = blend(rect.width*.83/(190*matrix.a),1,travel);
  const tilt = blend(.79,1,travel);
  const angle = 300*ease((t-1.78)/.83);
  record.setAttribute("opacity","1");
  record.setAttribute("transform",`translate(${x} ${y}) scale(${scale} ${scale*tilt}) translate(-105 -110)`);
  cover.setAttribute("transform",`rotate(${angle} 105 110)`);
  rotation = angle;
  flightShadow.setAttribute("cx",x+5*(1-travel));
  flightShadow.setAttribute("cy",y+23*(1-travel));
  flightShadow.setAttribute("rx",94*scale);
  flightShadow.setAttribute("ry",88*scale*tilt);
  flightShadow.setAttribute("opacity",.26*extract*(1-travel));
  return true;
}
function drawSleeveFlight(t) {
  const flight = sleeveFlight;
  if (!flight || t < 1.45) return false;
  if (t >= (flight.fromDeck ? 2.61 : 2.56)) { endSleeveFlight(); return false; }
  const matrix = flight.matrix || (flight.matrix = element("disc").getScreenCTM());
  if (!matrix || !matrix.a || !matrix.d) { endSleeveFlight(); return false; }
  if (flight.fromDeck) return drawExtractedRecord(flight,matrix,t);
  const {rect,copy} = flight;
  const grow = ease((t-1.45)/0.53), travel = ease((t-1.98)/0.58);
  const targetX = matrix.e + 105*matrix.a, targetY = matrix.f + 98*matrix.d;
  const width = 190*matrix.a*1.12, height = 190*matrix.d*1.12;
  const startX = rect.left + rect.width/2, startY = rect.top + rect.height/2;
  const liftX = Math.max(width/2,Math.min(innerWidth-width/2,startX));
  const liftY = Math.max(height/2,Math.min(innerHeight-height/2,startY));
  const x = (startX+(liftX-startX)*grow)*(1-travel)+targetX*travel;
  const y = (startY+(liftY-startY)*grow)*(1-travel)+targetY*travel;
  copy.style.visibility = "visible";
  // Rasterise the flying artwork at its landing size, even on receivers
  // that keep a transformed element in a single low-resolution texture.
  if (flight.width !== width || flight.height !== height) {
    copy.style.width = width+"px";
    copy.style.height = height+"px";
    flight.width = width;
    flight.height = height;
  }
  copy.style.transform = "translate("+x+"px,"+y+"px) scale("+(rect.width/width+(1-rect.width/width)*grow)+","+(rect.height/height+(1-rect.height/height)*grow)+") translate(-50%,-50%)";
  copy.style.borderRadius = (8+42*grow)+"%";
  copy.style.setProperty("--spindle-opacity",grow);
  return true;
}
function clearExchange() {
  endSleeveFlight();
  hideLeaningSleeve(true);
  placeArmBehindDisc(false);
  titlesReleased = true;
  spare.setAttribute("opacity", "0");
  spare.removeAttribute("transform");
  record.removeAttribute("transform");
  record.removeAttribute("opacity");
}


function measureFlight() {
  const matrix = element("disc").getScreenCTM();
  if (matrix?.a > 0) flightDistance = deckRight
    ? -matrix.e / matrix.a - 230 : (innerWidth-matrix.e)/matrix.a + 10;
}
function advanceDeckSequence() {
  const current = document.body.dataset.deck;
  const incoming = player.getMediaInformation()?.customData?.turntable;
  // Build 52 sends the selected layout per track. After four Kids songs the
  // sender can wrap back to Kids, so retain a different offered layout.
  if (incoming && incoming.slug !== current) nextDeckLayout = incoming;
  const kids = current === "kids";
  if (songOnSide < (kids ? kidsFinishes.length : 3)) {
    songOnSide++;
    if (kids) paintKidsFinish(songOnSide-1);
    return;
  }
  songOnSide = 1;
  deckRight = !deckRight;
  document.body.classList.toggle("deckRight", deckRight);
  if (nextDeckLayout || incoming) setDeck(nextDeckLayout || incoming);
  else readDeck(player.getMediaInformation());
  nextDeckLayout = undefined;
  measureFlight();
}
function prepareChange(contentId) {
  freezePlatter();
  departureAngle = lastArmAngle;
  measureFlight();
  titlesReleased = !lastRecord;
  if (stage !== "waiting") {
    [record, spare] = [spare, record];
    cover = record.querySelector("image");
    // Set the incoming sleeve angle while the spare disc is still hidden.
    // Its previous painted angle and the outgoing motor phase can differ.
    rotation = 0;
    cover.setAttribute("transform", "rotate(0 105 110)");
    cover.removeAttribute("href");
    currentArt = undefined;
    readSleeveLighting(null);
    artworkLoaded = false;
  }
  pendingTrack = contentId;
  hasOutgoing = Boolean(lastRecord);
  record.setAttribute("opacity", "0");
  spare.setAttribute("opacity", lastRecord ? "1" : "0");
  spare.removeAttribute("transform");
  stage = "waiting";
}
function ease(t) {
  const x = Math.max(0, Math.min(1, t));
  return x*x*(3-2*x);
}
function blend(a, b, t) { return a + (b-a)*ease(t); }
function flyDisc(group, visible, travel, height) {
  const scale = 1 + 0.12*height;
  const opacity = visible ? "1" : "0";
  if (group.getAttribute("opacity") !== opacity) group.setAttribute("opacity", opacity);
  if (!visible) return;
  group.setAttribute("transform",
    `translate(${flightDistance*travel} ${-12*height}) translate(105 110) scale(${scale}) translate(-105 -110)`);
}
// Moving the image slightly upward and away from its shadow makes the
// cueing lift visible while retaining the tonearm's fixed physical pivot.
let lastLift;
function liftStylus(height) {
  if (height === lastLift) return;
  lastLift = height;
  element("stylus").setAttribute("transform", "scale(1 " + (1-0.037*height) + ")");
  const shadow = element("cartridgeShadow");
  shadow.setAttribute("cy", (135 + height*4).toFixed(2));
  shadow.setAttribute("rx", (7 + height*1.6).toFixed(2));
  shadow.setAttribute("opacity", (.47 - height*.19).toFixed(2));
  element("stylus").style.filter = height > 0.02
    ? "drop-shadow(0 " + (2.5*height) + "px " + (1.3*height) + "px rgba(0,0,0,.68))" : "";
}
function armPosition(now) {
  // The tip lies at (-35.5, 134) relative to its bearing. At rest it faces down.
  const parked = -Math.atan2(35.5,134)*180/Math.PI;
  const runout = endAngle + 3;
  if (stage === "parked") { liftStylus(0); return parked; }
  if (stage === "waiting") return departureAngle;
  if (stage === "intro" || stage === "outro") {
    const t = cueTime = visualCueTime(now);
    if (stage === "outro") {
      if (t < 0.96) return blend(endAngle, runout, t/0.96);
      liftStylus(ease((t-0.96)/0.18)*(1-ease((t-1.74)/0.22)));
      return blend(runout, parked, (t-1.14)/0.60);
    }
    placeArmBehindDisc(t >= 0.36 && t < 2.82);
    const away = ease((t-0.60)/0.82);
    const arrival = ease((t-1.72)/0.84);
    flyDisc(spare, hasOutgoing && t < 1.42, away, ease((t-0.36)/0.24));
    const extracting = extractedArrival;
    if (extracting && t >= 1.45 && t < 2.03 && pendingTrack) updateMetadata();
    if (!titlesReleased && t >= (extracting ? 2.03 : 1.45)) {
      const wasRight = deckRight;
      titlesReleased = true;
      advanceDeckSequence();
      if (extracting) {
        hideLeaningSleeve(wasRight !== deckRight);
        if (sleeveFlight) sleeveFlight.matrix = null;
      }
      anchorSleeveFlight();
      updateMetadata();
    }
    const inFlight = drawSleeveFlight(t);
    if (!inFlight || !extracting) {
      const lifted = extracting ? 0 : 1-ease((t-2.56)/0.26);
      flyDisc(record, !inFlight && t >= 1.72, 1-arrival, lifted);
    }
    const parkingLift = Math.abs(departureAngle-parked)>1
      ? ease(t/0.07)*(1-ease((t-0.27)/0.08)) : 0;
    const pickupLift = ease((t-2.83)/0.15)*(1-ease((t-3.30)/0.17));
    if (t >= 3.30) applySleeveLighting();
    liftStylus(Math.max(parkingLift,pickupLift));
    if (t < 0.36) return blend(departureAngle, parked, (t-0.07)/0.2);
    return blend(parked, deckAngle, (t-2.98)/0.32);
  }
  liftStylus(0);
  if (stage === "landed") {
    if (!audio.currentSrc || audio.currentSrc.includes("vinyl-intro-v52") || !(audio.duration > 0) || audio.readyState < 2 || audio.paused) return deckAngle;
    stage = "music";
  }
  if (!audio.currentSrc || /vinyl-(intro|outro)-v/.test(audio.currentSrc) || !Number.isFinite(audio.duration) || audio.duration <= 0 || audio.ended) return lastArmAngle;
  const fraction = audio.duration > 0 ? Math.min(1, audio.currentTime/audio.duration) : 0;
  return blendLinear(fraction);
}
function blendLinear(fraction) {
  return deckAngle + fraction*(endAngle-deckAngle);
}
let currentArt;
let lightingKey;
let palette;
let paintedPalette;
// Video thumbnails can include matching black bars inside the JPEG itself.
function discArtScale(image) {
  const n = 96, canvas = document.createElement("canvas");
  canvas.width = canvas.height = n;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0, n, n);
  const pixels = ctx.getImageData(0, 0, n, n).data;
  function pairedBars(vertical) {
    const dark = line => {
      let lit = 0;
      for (let i = 0; i < n; i++) {
        const j = (vertical ? i*n+line : line*n+i)*4;
        if (Math.max(pixels[j],pixels[j+1],pixels[j+2]) > 25 && ++lit > 2) return false;
      }
      return true;
    };
    let start = 0, end = 0;
    while (start < 24 && dark(start)) start++;
    while (end < 24 && dark(n-1-end)) end++;
    return start >= 2 && end >= 2 && Math.abs(start-end) <= 2 && Math.max(start,end) < 24
      ? Math.max(start,end)+1 : 0;
  }
  const w = image.naturalWidth, h = image.naturalHeight;
  return Math.max(1, Math.min(w,h)/Math.min(w*(1-2*pairedBars(true)/n),h*(1-2*pairedBars(false)/n)));
}
// Some video sleeves frame a landscape photograph on a solid square mount.
// Measure the connected central picture so separate lettering outside it
// does not determine the visible record diameter.
function insetPhotoCrop(image) {
  const w=image.naturalWidth, h=image.naturalHeight;
  if (w < h*1.3) return null;
  const n=96, canvas=document.createElement("canvas");
  canvas.width=canvas.height=n;
  const ctx=canvas.getContext("2d");
  ctx.drawImage(image,(w-h)/2,0,h,h,0,0,n,n);
  const data=ctx.getImageData(0,0,n,n).data;
  const ref=(48*n+4)*4;
  const marked=(x,y)=>{
    const i=(y*n+x)*4;
    return Math.max(...[0,1,2].map(c=>Math.abs(data[i+c]-data[ref+c])))>20;
  };
  // Require a continuous matching mount on both sides of the photograph.
  for(let y=22;y<74;y+=2) if(marked(4,y)||marked(91,y)) return null;
  function rowHasPhoto(y) {
    let count=0;
    for(let x=8;x<88;x++) if(marked(x,y)) count++;
    return count>=22;
  }
  let top=48, bottom=48;
  if (!rowHasPhoto(48)) return null;
  while(top>0 && rowHasPhoto(top-1)) top--;
  while(bottom<95 && rowHasPhoto(bottom+1)) bottom++;
  if(top<9 || bottom>86 || bottom-top<38) return null;
  let left=n,right=-1;
  for(let y=top;y<=bottom;y++) for(let x=5;x<91;x++) {
    if(marked(x,y)) {left=Math.min(left,x);right=Math.max(right,x);}
  }
  if(left<7 || right>88 || right-left<bottom-top) return null;
  const scale=n/(bottom-top-2);
  return {scale, dx:(48-(left+right+1)/2)*190*scale/n,
    dy:(48-(top+bottom+1)/2)*190*scale/n};
}
function sizeDiscArt(scale, dx=0, dy=0) {
  const size = 190*scale;
  cover.setAttribute("x",105-size/2+dx);
  cover.setAttribute("y",110-size/2+dy);
  cover.setAttribute("width",size);
  cover.setAttribute("height",size);
}
function readSleeveLighting(url) {
  const key = lightingKey = {};
  palette = ["#514763","#4b405e"];
  if (!url) return;
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.onload = () => {
    if (lightingKey !== key) return;
    try {
      const bars = discArtScale(image);
      const photo = bars === 1 && insetPhotoCrop(image);
      if (photo) sizeDiscArt(photo.scale, photo.dx, photo.dy);
      else sizeDiscArt(bars);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 24;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image,0,0,24,24);
      const pixels = ctx.getImageData(0,0,24,24).data;
      const bins = new Map();
      for (let i=0; i<pixels.length; i+=4) {
        const [r,g,b,a] = pixels.subarray(i,i+4);
        const hi=Math.max(r,g,b), lo=Math.min(r,g,b), delta=hi-lo;
        if (a<160 || hi<36 || delta<18) continue;
        const hue = hi===r ? (g-b)/delta : hi===g ? 2+(b-r)/delta : 4+(r-g)/delta;
        const bin = (Math.round(hue*2)+12)%12;
        const v = bins.get(bin) || {bin,weight:0,r:0,g:0,b:0};
        v.weight+=delta; v.r+=r*delta; v.g+=g*delta; v.b+=b*delta; bins.set(bin,v);
      }
      const ranked=[...bins.values()].sort((a,b)=>b.weight-a.weight);
      if (ranked.length) {
        const first=ranked[0], second=ranked.find(v=>Math.min(Math.abs(v.bin-first.bin),12-Math.abs(v.bin-first.bin))>=2) || first;
        const tint=(v,strength)=>"rgb("+[v.r,v.g,v.b].map(n=>Math.round(Math.min(255,24+n/v.weight*strength))).join(",")+")";
        palette=[tint(first,.95),tint(second,.68)];
      }
    } catch { /* Neutral lighting for unreadable artwork. */ }
  };
  image.src=url;
}
function applySleeveLighting() {
  if (!palette || palette===paintedPalette) return;
  paintedPalette=palette;
  const light=element("lighting");
  document.body.style.setProperty("--glow",palette[0]);
  light.style.setProperty("--reflection",palette[1]);

}
let artworkLoaded = false;
for (const image of [cover, spare.querySelector("image")]) {
  image.addEventListener("load", () => {
    image.removeAttribute("visibility");
    if (image === cover) artworkLoaded = Boolean(image.getAttribute("href"));
  });
  image.addEventListener("error", () => {
    image.setAttribute("visibility", "hidden");
    if (image === cover) artworkLoaded = false;
  });
}
let partyFinished = false;
let hasUpcoming = false;
let inviteQr = "";
let showPartyQr = true;
let closesAt = 0;
let encoreBallot = null;
let latestInvite;
let encoreSignature;
let announcedBallot;
let voteAnnouncement;
function playVoteAnnouncement(ballot, media) {
  if (!ballot?.voteAnnouncement || Number.isInteger(ballot.winner) || ballot.closesAt <= Date.now() ||
      ballot.id === announcedBallot || !media?.contentId || typeof AudioContext !== "function") return;
  const expected = new URL("encore-vote", new URL(media.contentId, location.href)).href;
  if (ballot.voteAnnouncement !== expected) return;
  announcedBallot = ballot.id;
  const context = new AudioContext();
  const controller = new AbortController();
  const cue = {id:ballot.id,context,source:null,finish};
  let resumeAt;
  const volume = audio.volume;
  const sessionTrack = audio.currentSrc;
  const timer = setTimeout(finish,8500);
  voteAnnouncement = cue;
  async function finish() {
    if (voteAnnouncement !== cue) return;
    voteAnnouncement = null;
    clearTimeout(timer);
    controller.abort();
    await context.close().catch(() => {});
    const current = player.getMediaInformation();
    if (!latestInvite?.welcome && resumeAt !== undefined && current?.contentId === media.contentId && audio.paused &&
        !audio.ended && stage === "music") {
      // The Frame can keep its music decoder stalled after another audio source.
      // Reload the same item at its saved position to reacquire the output.
      const resume = new cast.framework.messages.LoadRequestData();
      resume.media = {...current,customData:{...current.customData,partyInvite:latestInvite}};
      resume.currentTime = Math.max(.001,resumeAt);
      resume.autoplay = true;
      player.load(resume).catch(() => player.play());
    }
    showInvite();
  }
  Promise.all([
    fetch(expected,{signal:controller.signal}).then(response => {
      if (!response.ok) throw new Error("Voting announcement unavailable");
      return response.arrayBuffer();
    }).then(bytes => context.decodeAudioData(bytes)),
    context.resume()
  ]).then(([buffer]) => {
    if (voteAnnouncement !== cue) return;
    const gain = context.createGain();
    gain.gain.value = audio.muted ? 0 : volume;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(gain).connect(context.destination);
    source.onended = finish;
    cue.source = source;
    cue.startedAt = context.currentTime;
    if (!audio.paused && audio.currentSrc === sessionTrack && stage === "music") {
      resumeAt = audio.currentTime;
      player.pause();
    }
    source.start();
  }).catch(finish);
}
function showEncore() {
  const panel = element("encoreBallot");
  const winningTrack = Boolean(encoreBallot && player.getMediaInformation()?.customData?.encoreId === encoreBallot.id);
  const showing = Boolean(encoreBallot && !encoreBallot.finished && !voteAnnouncement && !(winningTrack && ["landed","music","outro"].includes(stage)));
  panel.hidden = !showing;
  document.body.classList.toggle("withEncore", showing);
  if (!showing) return;
  const signature = JSON.stringify(encoreBallot);
  if (signature === encoreSignature) return;
  encoreSignature = signature;
  const winner = encoreBallot.winner;
  element("encoreTitle").textContent = Number.isInteger(winner) ? "Encore winner" : "Vote for the encore";
  const choices = element("encoreChoices");
  choices.replaceChildren();
  encoreBallot.choices.forEach((song, index) => {
    if (Number.isInteger(winner) && index !== winner) return;
    const choice = document.createElement("li");
    if (index === winner) choice.className = "encore-winner";
    const sleeve = document.createElement("div");
    sleeve.className = "sleeve";
    if (song.art) {
      const image = new Image();
      image.alt = "";
      image.src = song.art;
      sleeve.append(image);
    }
    const title = document.createElement("strong");
    title.textContent = song.title;
    const artist = document.createElement("span");
    artist.textContent = song.artist;
    choice.append(sleeve, title, artist);
    choices.append(choice);
  });
}

const lastOrdersSign = element("lastOrdersSign");
const oneLastDance = element("oneLastDance");
function updateLastOrdersSign() {
  const active = closesAt > 0 && !partyFinished;
  const finalTrack = active && !hasUpcoming && queueSignature !== undefined
    && lastRecord && displayedTrack === lastRecord && !pendingTrack
    && stage === "music" && titlesReleased && audio.readyState >= 2 && !audio.ended
    && (!encoreBallot || player.getMediaInformation()?.customData?.encoreId === encoreBallot.id);
  lastOrdersSign.hidden = !active;
  oneLastDance.hidden = !finalTrack;
}
let welcomeSignature;
function updateWelcome(invite) {
  const panel = element("welcome");
  const welcome = invite?.welcome;
  const requestsOpen = !closesAt || closesAt > Date.now();
  panel.hidden = !welcome?.name || !inviteQr || !requestsOpen;
  // A rejoined receiver can still be playing media from the previous sender.
  if (!panel.hidden && !audio.paused) {
    player.pause();
    audio.pause();
  }
  if (panel.hidden) return;
  const signature = JSON.stringify([welcome, inviteQr, invite.label]);
  if (signature === welcomeSignature) return;
  welcomeSignature = signature;
  const heading = element("welcomeTitle");
  heading.textContent = welcome.name;
  heading.toggleAttribute("data-long", welcome.name.length > 27);
  heading.style.fontSize = "";
  // Wide glyphs can fill three lines before the host reaches the name limit.
  for (let size = 4; size >= 2.5 && heading.scrollHeight > heading.clientHeight + 0.3 * parseFloat(getComputedStyle(heading).lineHeight); size -= .25)
    heading.style.fontSize = size + "vw";
  element("welcomeQr").src = inviteQr;
  element("welcomeAddress").textContent = invite.label || "";
  const list = element("welcomeFeatured");
  list.replaceChildren();
  const featured = Array.isArray(welcome.featured) ? welcome.featured.slice(0, 3) : [];
  element("welcomeSelection").hidden = !featured.length;
  for (const track of featured) {
    const row = document.createElement("li");
    const sleeve = document.createElement("div");
    sleeve.className = "sleeve";
    if (track.art) {
      const image = new Image();
      image.alt = "";
      image.addEventListener("error", () => image.remove(), {once:true});
      image.src = track.art;
      sleeve.append(image);
    }
    const title = document.createElement("strong");
    title.textContent = track.title;
    const artist = document.createElement("span");
    artist.className = "welcomeArtist";
    artist.textContent = track.artist;
    row.append(sleeve, title, artist);
    list.append(row);
  }
}
audio.addEventListener("playing", () => {
  if (latestInvite?.welcome) updateWelcome(latestInvite);
  else element("welcome").hidden = true;
});
function showInvite() {
  updateWelcome(latestInvite);
  updateLastOrdersSign();
  showEncore();
  const voting = encoreBallot && !Number.isInteger(encoreBallot.winner) && !encoreBallot.finished && Date.now() < encoreBallot.closesAt && !voteAnnouncement;
  const showQrPanel = (showPartyQr || voting) && Boolean(inviteQr);
  const featured = showQrPanel && partyFinished;
  document.body.classList.toggle("partyFinished", featured);
  element("invite").hidden = !inviteQr || (!showQrPanel && !closesAt);
  element("requestHint").hidden = !showQrPanel || hasUpcoming || featured;
  const minutes = Math.ceil((closesAt-Date.now())/60000);
  const closed = closesAt > 0 && minutes <= 0;
  element("inviteQr").hidden = closed || !showQrPanel;
  element("inviteHost").hidden = closed || !showQrPanel;
  if (voting) {
    element("requestHint").hidden = true;
    element("inviteQr").hidden = false;
    element("inviteHost").hidden = false;
    element("inviteText").textContent = "Scan to vote for the encore";
    return;
  }
  if (closesAt > 0) {
    element("requestHint").hidden = true;
    element("inviteText").textContent = closed ? (featured ? "The queue has finished. Thanks for the music!" : "Requests closed · Playing out the queue") : "Last orders · Requests close in "+minutes+" min";
    return;
  }
  element("inviteText").textContent = featured ? "The queue is empty. Choose the next song." : "Scan to\nrequest\na song";
}
setInterval(()=>{if(closesAt) showInvite()},1000);
function setInvite(invite, media = player.getMediaInformation()) {
  latestInvite = invite;
  closesAt = Number(invite?.closesAt) || 0;
  encoreBallot = invite?.encore?.choices?.length === 3 ? invite.encore : null;
  if (voteAnnouncement && (encoreBallot?.id !== voteAnnouncement.id || Number.isInteger(encoreBallot.winner)))
    voteAnnouncement.finish();
  playVoteAnnouncement(encoreBallot, media);
  if (encoreBallot?.finished && stage === "parked" && !hasUpcoming) partyFinished = true;
  const qr = typeof invite?.qr === "string" && invite.qr.startsWith("data:image/png;base64,") ? invite.qr : "";
  if (qr !== inviteQr) {
    if (qr) element("inviteQr").src = qr;
    else element("inviteQr").removeAttribute("src");
    inviteQr = qr;
  }
  element("inviteHost").textContent = invite?.label || "";
  showInvite();
}
receiver.addCustomMessageListener("urn:x-cast:local.mp3android.party", event => {
  const data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
  if (data?.finished) {
    if (data.finished === lastRecord && !hasUpcoming && (!encoreBallot || encoreBallot.finished)) { partyFinished = true; showInvite(); }
  } else setInvite(data);
});
let queueSignature;
function showQueue(queued) {
  const songs = Array.isArray(queued?.upcoming) ? queued.upcoming.slice(0, 6)
    : queued?.next && queued.nextTitle ? [{title:queued.nextTitle, artist:queued.nextArtist}] : [];
  const signature = JSON.stringify(songs);
  if (signature === queueSignature) return;
  queueSignature = signature;
  if (approvalStartTimer !== undefined) scheduleApproval();
  hasUpcoming = songs.length > 0;
  document.body.classList.toggle("withQueue",hasUpcoming);
  showInvite();
  const list = element("queueList");
  const previous = new Map();
  for (const row of list.children) {
    const key=row.dataset.song;
    if (!previous.has(key)) previous.set(key,[]);
    previous.get(key).push(row.offsetTop);
  }
  const hadRows = list.children.length > 0;
  list.textContent = "";
  element("upNext").hidden = !songs.length;
  songs.forEach((song, index) => {
    const row = document.createElement("li");
    const number = document.createElement("b");
    number.textContent = index + 1;
    const sleeve = document.createElement("div");
    sleeve.className = "sleeve";
    if (song.art) {
      const img = document.createElement("img");
      img.alt = "";
      img.onerror = () => img.remove();
      img.src = song.art;
      sleeve.appendChild(img);
    }
    const text = document.createElement("div");
    text.className = "track";
    const title = document.createElement("strong"), artist = document.createElement("small");
    title.textContent = song.title || "";
    artist.textContent = [song.artist, song.guestName ? "Chosen by " + song.guestName : ""].filter(Boolean).join(" · ");
    text.append(title,artist);
    row.append(number,sleeve,text);
    row.dataset.song = JSON.stringify([song.title,song.artist,song.guestName]);
    list.appendChild(row);
  });
  Array.from(list.children).forEach(row => {
    if (!hadRows || !row.animate) return;
    const old = previous.get(row.dataset.song)?.shift();
    if (old === row.offsetTop) return;
    const from = old === undefined ? {opacity:0} : {transform:"translateY("+(old-row.offsetTop)+"px)"};
    row.animate([from,{opacity:1,transform:"translateY(0)"}],{duration:380,easing:"ease-out"});
  });
}
function updateMetadata() {
  const media = player.getMediaInformation();
  if (!media || (pendingTrack && media.contentId !== pendingTrack)) return;
  pendingTrack = undefined;
  if (titlesReleased && media?.contentId !== displayedTrack) {
    if (!displayedTrack) readDeck(media);
    displayedTrack = media.contentId;
  }
  if (media?.contentId) lastRecord = media.contentId;
  const metadata = media?.metadata;
  if (titlesReleased) {
    element("title").textContent = metadata?.title || "Platinum Jukebox";
    element("artistName").textContent = metadata?.artist || "";
    element("nowLabel").hidden = !metadata?.title;
    element("chosen").textContent = media.customData?.guestName ? "Chosen by " + media.customData.guestName : "";
    element("year").textContent = media.customData?.year || "";
    showQueue(queueFlags());

  }
  const url = metadata?.images?.[0]?.url;
  if (media?.contentId && url !== currentArt) {
    artworkLoaded = false;
    cover.setAttribute("visibility", "hidden");
    sizeDiscArt(1);
    if (url) cover.setAttribute("href", url);
    else cover.removeAttribute("href");
    currentArt = url;
    readSleeveLighting(url);
  }
}
let queueUpdate;
receiver.addCustomMessageListener("urn:x-cast:local.mp3android.queue", event => {
  queueUpdate = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
});
function queueFlags() {
  const media = player.getMediaInformation();
  return queueUpdate && queueUpdate.contentId === media?.contentId ? queueUpdate : media?.customData;
}
function skipTrack(direction, confirmOnTablet = false) {
  const media = player.getMediaInformation();
  if (media && queueFlags()?.[direction] && media.contentId.endsWith("/audio")) {
    if (queueFlags().castControls) {
      receiver.sendCustomMessage("urn:x-cast:local.mp3android.controls", undefined,
        {contentId:media.contentId, direction});
      if (confirmOnTablet) {
        // The tablet gives every load its own URL. Its HTTP handler also
        // checks the current entry before applying a delayed command.
        const original = media.contentId;
        setTimeout(() => {
          if (player.getMediaInformation()?.contentId === original && pendingTrack !== original)
            fetch(original.slice(0, -5) + direction, {method:"POST"}).catch(console.error);
        }, 1500);
      }
      return;
    }
    fetch(media.contentId.slice(0, -5) + direction, {method: "POST"}).catch(console.error);
  }
}
player.setMessageInterceptor(cast.framework.messages.MessageType.QUEUE_UPDATE, request => {
  if (request.jump === 1 || request.jump === -1) {
    skipTrack(request.jump === 1 ? "next" : "previous");
    return null;
  }
  return request;
});
const playTime = element("playTime");
const playTimeFill = element("playTimeFill");
const playTimeElapsed = element("playTimeElapsed");
const playTimeLeft = element("playTimeLeft");
let displayedProgress = -1;
function playbackTime(seconds) {
  const total = Math.max(0, seconds);
  return Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0");
}
function updatePlaybackTime() {
  const duration = audio.duration;
  const showing = stage === "music" && Number.isFinite(duration) && duration > 0 && !partyFinished
    && player.getMediaInformation()?.contentId === lastRecord;
  if (playTime.hidden === showing) playTime.hidden = !showing;
  if (!showing) return;
  const position = Math.min(duration, Math.max(0, audio.currentTime));
  const progress = Math.round(position / duration * 1000);
  const elapsed = playbackTime(Math.floor(position));
  const remaining = "−" + playbackTime(Math.ceil(duration - position));
  if (playTimeElapsed.textContent !== elapsed) playTimeElapsed.textContent = elapsed;
  if (playTimeLeft.textContent !== remaining) playTimeLeft.textContent = remaining;
  if (progress === displayedProgress) return;
  playTimeFill.style.transform = "scaleX(" + progress / 1000 + ")";
  displayedProgress = progress;
}
setInterval(updatePlaybackTime, 250);
let remoteMode = "";
let seekTarget = 0;
let direction = "next";
let hideTimer;
let pendingPanelId;
function closeControls() {
  clearTimeout(hideTimer);
  element("remote").hidden = true;
  document.body.classList.remove("controlsOpen");
  remoteMode = "";
  pendingPanelId = undefined;
  element("trackStatus").textContent = "";
}
function showControls(mode) {
  remoteMode = mode;
  document.body.classList.add("controlsOpen");
  element("remote").hidden = false;
  element("seekPanel").hidden = mode !== "seek";
  element("trackPanel").hidden = mode !== "track";
  clearTimeout(hideTimer);
  hideTimer = setTimeout(closeControls, 8000);
  if (mode === "seek") {
    const seconds = Math.floor(seekTarget);
    element("seekTime").textContent = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
    element("seekBar").value = seekTarget / audio.duration;
  } else {
    const data = queueFlags();
    for (const id of ["previous", "next"]) element(id).disabled = !data?.[id];
    if (element(direction).disabled) direction = direction === "next" ? "previous" : "next";
    for (const id of ["previous", "next"]) {
      element(id).classList.toggle("selected", id === direction && !element(id).disabled);
    }
    if (!element(direction).disabled) element(direction).focus();
  }
}
function choosePanelTrack(id) {
  if (remoteMode !== "track" || pendingPanelId || !queueFlags()?.[id]) return;
  pendingPanelId = id;
  element("trackStatus").textContent = id === "next" ? "Playing next track…" : "Playing previous track…";
  clearTimeout(hideTimer);
  hideTimer = setTimeout(closeControls, 5000);
  skipTrack(id, true);
}
for (const id of ["previous", "next"]) element(id).onclick = () => choosePanelTrack(id);
audio.addEventListener("emptied", closeControls);
document.addEventListener("keydown", event => {
  if (!element("welcome").hidden) return;
  const key = event.key;
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key) &&
      !(remoteMode && ["Enter", "Escape", "Backspace", "Back"].includes(key))) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.repeat && remoteMode !== "seek") return;
  if (key === "ArrowUp") {
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      seekTarget = audio.currentTime;
      showControls("seek");
    }
  } else if (key === "ArrowDown") {
    direction = "next";
    showControls("track");
  } else if (key === "Enter") {
    if (remoteMode === "seek") audio.currentTime = seekTarget;
    if (remoteMode === "track") { choosePanelTrack(direction); return; }
    closeControls();
  } else if (key === "ArrowLeft" || key === "ArrowRight") {
    const forward = key === "ArrowRight";
    if (remoteMode === "seek") {
      seekTarget = Math.min(audio.duration, Math.max(0, seekTarget + (forward ? 15 : -15)));
      showControls("seek");
    } else if (remoteMode === "track") {
      direction = forward ? "next" : "previous";
      showControls("track");
    } else skipTrack(forward ? "next" : "previous");
  } else closeControls();
}, true);
const availability = {};
setInterval(() => {
  updateMetadata();
  const data = queueFlags();
  for (const [direction, flag] of [["next", "QUEUE_NEXT"], ["previous", "QUEUE_PREV"]]) {
    const enabled = Boolean(data?.[direction]);
    const command = cast.framework.messages.Command[flag];
    if (availability[direction] !== enabled) {
      availability[direction] = enabled;
      if (enabled) player.addSupportedMediaCommands(command, true);
      else player.removeSupportedMediaCommands(command, true);
    }
  }
}, 500);
let beatTrack, beatMode = "Off", beatOpacity = 0;
const stereoWindows = new Map();
const vuShades = ["L","R"].map(channel => element("vu"+channel));
const vuMarkers = vuShades.map(shade => shade.nextElementSibling);
const vuLevels = [0,0];
const vuPeaks = [0,0];
function updateMeterDisplay(channel, level, elapsed) {
  const peak = Math.max(level, vuPeaks[channel] - elapsed * .66);
  const position = Math.round(level * 200) / 2;
  const marker = Math.round(peak * 200) / 2;
  if (position !== Math.round(vuLevels[channel] * 200) / 2)
    vuShades[channel].style.transform = "translateX(" + position + "%)";
  if (marker !== Math.round(vuPeaks[channel] * 200) / 2) {
    vuMarkers[channel].style.transform = "translateX(" + (marker - 100) + "%)";
    vuMarkers[channel].style.opacity = marker >= 2 ? "1" : "0";
  }
  vuLevels[channel] = level;
  vuPeaks[channel] = peak;
}
function resetMeters() {
  stereoWindows.clear();
  element("vuPanel").hidden = true;
  for (let ch=0; ch<2; ch++) updateMeterDisplay(ch, 0, 2);
}
function paintMeters(elapsed) {
  if (element("vuPanel").hidden) return;
  const ms = Math.floor(audio.currentTime * 1000);
  const start = Math.floor(ms/12000)*12000;
  const samples = stage === "music" && !audio.paused && !audio.ended && audio.readyState >= 2
    ? stereoWindows.get(start) : null;
  const index = 2*Math.floor((ms-start)/50);
  for (let ch=0; ch<2; ch++) {
    // Full scale corresponds to -9 dBFS RMS.
    const target = Math.min(1,(samples?.[index+ch] || 0)/90.5);
    const level = vuLevels[ch] + (target-vuLevels[ch])*(1-Math.exp(-elapsed/(target>vuLevels[ch]? .095:.22)));
    updateMeterDisplay(ch, level, elapsed);
  }
}
const beatWindows = new Map();
let smokeEnabled = false;
let mirrorBallEnabled = true;
let currentMirrorMode, mirrorPulse = 0;
function paintMirrorBall(playing, pulse) {
  const body = document.body;
  body.classList.toggle("mirrorHidden", !mirrorBallEnabled);
  const mode = mirrorBallEnabled && body.dataset.deck === "dj" ? beatMode.toLowerCase().split(" ")[0] : "off";
  if (mode !== currentMirrorMode) {
    body.dataset.mirrorMode = mode;
    currentMirrorMode = mode;
  }
  body.classList.toggle("mirrorTurning",playing && mode !== "off");
  const level = mode === "off" ? 0 : Math.round(pulse*16);
  if (level !== mirrorPulse) {
    mirrorPulse = level;
    element("mirrorReflections").style.setProperty("--mirror-pulse",level/16);
  }
}
const drivers = document.querySelectorAll("#underground .driver");
const lowMotion = matchMedia("(prefers-reduced-motion: reduce)");
let coneStep = -1;
function paintBass(bass) {
  // Use the sender's 50 ms low-pass samples. Only touch three small layers.
  const gain = beatMode === "Ultimate Party" ? 1 : beatMode === "Party" ? .75 : .38;
  const step = lowMotion.matches ? 0 : Math.round(Math.min(1,bass/205)*gain*16);
  if (step === coneStep) return;
  coneStep = step;
  for (const driver of drivers) {
    driver.style.transform = "scale(" + (.86+step*.014) + ")";
    driver.style.opacity = String(step/18);
  }
}
function updateClubScene(playing) {
  const active = playing && document.body.classList.contains("nightclub") && beatMode !== "Off";
  document.body.classList.toggle("clubLive",active);
  document.body.classList.toggle("clubParty",active && beatMode === "Party");
  document.body.classList.toggle("ultimateLive",playing && beatMode === "Ultimate Party");
  document.body.classList.toggle("fogLive",playing && smokeEnabled);
}
const beatLayer = element("beatLight");
function resetBeatLighting(media) {
  cinematic = media.customData?.cinematic === true;
  resetMeters();
  beatTrack = media.contentId;
  applyRooms(media.customData || {});
  smokeEnabled = media.customData?.smoke === true;
  document.body.classList.toggle("groovesUnlit", media.customData?.grooveLighting === false);
  mirrorBallEnabled = media.customData?.mirrorBall !== false;
  showPartyQr = media.customData?.showPartyQr !== false;
  const sleeveChoice = media.customData?.nextSleeve;
  nextSleeveMode = nextSleeveChoices.includes(sleeveChoice) ? sleeveChoice : "nearEnd";
  updateClubScene(false);
  beatMode = media.customData?.beatLighting || "Off";
  paintMirrorBall(false,0);
  beatWindows.clear();
  beatOpacity = 0;
  beatLayer.style.opacity = "0";
}
receiver.addCustomMessageListener("urn:x-cast:local.mp3android.beat", event => {
  const data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
  if (!data || data.contentId !== beatTrack || !["Off","Subtle","Party","Ultimate Party"].includes(data.mode)) return;
  if (Number.isSafeInteger(data.start) && data.start >= 0 && data.start % 12000 === 0 &&
      typeof data.stereo === "string" && /^[A-Za-z0-9+/]{640}$/.test(data.stereo)) {
    stereoWindows.set(data.start,Uint8Array.from(atob(data.stereo),c=>c.charCodeAt(0)));
    if (stereoWindows.size>4) stereoWindows.delete(stereoWindows.keys().next().value);
    element("vuPanel").hidden=false;
  }
  beatMode = data.mode;
  if (typeof data.cinematic === "boolean") cinematic = data.cinematic;
  if (typeof data.livingRoom === "boolean" && (data.livingRoom !== livingRoomEnabled ||
      data.fireplace !== fireplaceEnabled || (data.nightclub !== false) !== clubEnabled || (data.arcade !== false) !== arcadeEnabled)) {
    applyRooms(data);
  }
  smokeEnabled = data.smoke === true;
  if (typeof data.showPartyQr === "boolean" && data.showPartyQr !== showPartyQr) {
    showPartyQr = data.showPartyQr;
    showInvite();
  }
  if (nextSleeveChoices.includes(data.nextSleeve)) {
    nextSleeveMode = data.nextSleeve;
    if (stage === "music") updateLeaningSleeve();
  }
  if (typeof data.grooveLighting === "boolean") document.body.classList.toggle("groovesUnlit", !data.grooveLighting);
  if (typeof data.mirrorBall === "boolean") mirrorBallEnabled = data.mirrorBall;
  if (!mirrorBallEnabled) paintMirrorBall(false,0);
  if (beatMode === "Off") {
    beatWindows.clear();
    beatOpacity = 0;
    beatLayer.style.opacity = "0";
  } else if (Number.isSafeInteger(data.start) && data.start >= 0 && data.start % 12000 === 0 &&
             typeof data.samples === "string" && data.samples.length === 640) {
    beatWindows.set(data.start, Uint8Array.from(atob(data.samples), c=>c.charCodeAt(0)));
    if (beatWindows.size > 4) beatWindows.delete(beatWindows.keys().next().value);
  }
});
function paintBeat(elapsed) {
  let target = 0, bass = 0;
  const playing = stage === "music" && !audio.paused && !audio.ended && audio.readyState >= 2 &&
    !/vinyl-(intro|outro)-v/.test(audio.currentSrc);
  updateClubScene(playing);
  if (beatMode !== "Off" && playing) {
    const ms = Math.floor(audio.currentTime*1000);
    const start = Math.floor(ms/12000)*12000;
    const samples = beatWindows.get(start);
    if (samples) {
      const i = Math.floor((ms-start)/50)*2;
      bass = samples[i] || 0;
      let pulse = 0;
      for (let k = 0; k < 5; k++) {
        const j = i-2*k;
        if (j < 0) break;
        const prev = j >= 2 ? samples[j-2] : (beatWindows.get(start-12000)?.[478] ?? samples[j]);
        pulse = Math.max(pulse, (samples[j]-prev)/90 * Math.exp(-k*.45));
      }
      target = Math.min(1, .65*Math.min(1,pulse) + .35*samples[i+1]/220) *
        (beatMode === "Ultimate Party" ? 1.18 : beatMode === "Party" ? .95 : .42);
    }
  }
  paintBass(document.body.classList.contains("clubLive") ? bass : 0);
  paintMirrorBall(playing,beatOpacity);
  if (target === 0 && beatOpacity === 0) return;
  const blend = 1-Math.exp(-elapsed/(target>beatOpacity ? .055 : .19));
  beatOpacity += (target-beatOpacity)*blend;
  if (target===0 && beatOpacity<.002) beatOpacity=0;
  beatLayer.style.opacity = beatOpacity.toFixed(3);
}
let rotation = 0;
const platterRevolutionMs = 1800;
let platterSpin;
function platterAngle() {
  const phase = platterSpin?.currentTime;
  return typeof phase === "number" ? (phase % platterRevolutionMs)*360/platterRevolutionMs : rotation;
}
function freezePlatter() {
  if (!platterSpin) return;
  rotation = platterAngle();
  platterSpin.cancel();
  platterSpin = undefined;
  cover.style.removeProperty("transform-origin");
  cover.setAttribute("transform", `rotate(${rotation} 105 110)`);
}
function spinPlatter(speed,elapsed) {
  if (speed === 1 && (stage === "music" || stage === "landed") && typeof cover.animate === "function") {
    if (!platterSpin) {
      cover.style.transformOrigin = "105px 110px";
      platterSpin = cover.animate([{transform:"rotate(0deg)"},{transform:"rotate(360deg)"}],
        {duration:platterRevolutionMs,iterations:Infinity,easing:"linear"});
      platterSpin.currentTime = rotation*platterRevolutionMs/360;
    }
    return;
  }
  freezePlatter();
  if (speed <= 0) return;
  rotation = (rotation + elapsed*speed*360000/platterRevolutionMs) % 360;
  cover.setAttribute("transform", `rotate(${rotation} 105 110)`);
}
let lastFrame;
let lastCueFrame;
let printToken = 0;
function showPrint(media) {
  const token = ++printToken;
  const image = new Image();
  const fallback = () => {
    if (token !== printToken) return;
    ++printToken;
    clearTimeout(dedicationTimer);
    showTextNote(media);
  };
  image.onerror = fallback;
  image.onload = () => {
    if (token !== printToken) return;
    clearTimeout(dedicationTimer);
    element("printFilm").replaceChildren(image);
    element("printMessage").textContent = (media.customData.dedication || "").trim().slice(0,80);
    element("printGuest").textContent = media.customData.guestName ? "— " + media.customData.guestName.slice(0,32) : "";
    const print = element("partyPrint");
    print.hidden = false;
    document.body.classList.add("printOpen");
    for (let size = 4.7; size >= 1.8; size -= .15) {
      element("printInk").style.fontSize = size + "vh";
      if (print.offsetHeight <= innerHeight * .515) break;
    }
    dedicationTimer = setTimeout(hideDedication, 15000);
  };
  dedicationTimer = setTimeout(fallback, 4000);
  image.src = media.contentId.replace(/\/audio$/, "/polaroid");
}
let pendingDedication;
let dedicationTimer;
function hideDedication() {
  ++printToken;
  document.body.classList.remove("printOpen");
  if (!element("partyPrint")) return;
  element("partyPrint").hidden = true;
  element("printFilm").replaceChildren();
  element("printMessage").textContent = element("printGuest").textContent = "";
  clearTimeout(dedicationTimer);
  element("noteSleeve").hidden = true;
}
function showDedication(media) {
  hideDedication();
  if (element("partyPrint") && media.customData?.polaroid === true && /[/]audio$/.test(media.contentId)) return showPrint(media);
  showTextNote(media);
}
function showTextNote(media) {
  const message = media.customData?.dedication?.trim();
  if (!message) return;
  const sleeve = element("noteSleeve");
  const messageEl = element("noteMessage");
  messageEl.textContent = message;
  const guest = media.customData.guestName;
  element("noteGuest").textContent = guest ? "— " + guest : "";
  const url = media.metadata?.images?.[0]?.url;
  element("notePhoto").style.backgroundImage = url ? "url(" + JSON.stringify(url) + ")" : "";
  sleeve.hidden = false;
  const paper = element("notePaper");
  for (let size = 7.2; size >= 2.0; size -= .2) {
    messageEl.style.fontSize = size + "vh";
    if (paper.scrollHeight <= paper.clientHeight && paper.scrollWidth <= paper.clientWidth) break;
  }
  dedicationTimer = setTimeout(hideDedication, 15000);
}
// Follow the existing Cast break clock (including any DJ delay). The light
// cannot start, seek, delay or otherwise control playback.
const houseDimmer = element("houseDimmer"), cueLight = element("cueLight");
let cinematic = false, houseLevel = 0, poolLevel = 0, holdTime = 0;
function resetCinema() {
  houseLevel = poolLevel = holdTime = 0;
  houseDimmer.style.opacity = cueLight.style.opacity = "0";
}
function paintCinema(angle,elapsed) {
  const running = stage === "outro" || (stage === "intro" && hasOutgoing);
  if (!running && !houseLevel && !poolLevel) return;
  if (!cinematic || lowMotion.matches || partyFinished || !element("welcome").hidden || !cueLayout) {
    if (houseLevel || poolLevel) resetCinema();
    return;
  }
  // Keep the room low between the two breaks, but release it if the queue ends.
  const holding = stage === "parked" || stage === "waiting";
  holdTime = holding ? holdTime + elapsed : 0;
  let house = holding && holdTime < 3 && hasUpcoming ? houseLevel : 0;
  let pool = 0;
  if (stage === "outro") {
    house = ease(cueTime/.83);
    pool = ease((cueTime-.22)/.66)*(1-ease((cueTime-1.72)/.46));
  } else if (stage === "intro" && hasOutgoing) {
    // A skip may have no run-out. Leave the picture disc fully lit in flight.
    house = 1-ease((cueTime-3.27)/.42);
    pool = .86*ease((cueTime-2.53)/.41)*(1-ease((cueTime-3.29)/.37));
  }
  // Ramp from the last rendered value to avoid a flash on skips or short cues.
  const approach = (a,b,step)=>a+Math.max(-step,Math.min(step,b-a));
  const nextHouse = approach(houseLevel,house,elapsed*(house>houseLevel ? 2.4 : 4));
  const nextPool = approach(poolLevel,pool,elapsed*5);
  if (nextHouse !== houseLevel) houseDimmer.style.opacity = String(nextHouse);
  if (nextPool !== poolLevel) cueLight.style.opacity = String(nextPool);
  houseLevel=nextHouse;poolLevel=nextPool;
  if (!poolLevel) return;
  // Same local tip, lift and bearing as the 1536 by 1024 SVG, on either side.
  const {pivotX,pivotY,armScale} = cueLayout;
  const r=angle*Math.PI/180, y=134*(1-.037*(lastLift||0));
  const xTip=pivotX-armScale*(35.5*Math.cos(r)+y*Math.sin(r));
  const yTip=pivotY+armScale*(y*Math.cos(r)-35.5*Math.sin(r));
  cueLight.firstElementChild.style.transform =
    'translate3d('+(xTip/1536*50-25)+'%,'+(yTip/1024*50-25)+'%,0)';
}
function render(now) {
  const elapsed = lastFrame === undefined ? 0 : Math.min(0.1,(now-lastFrame)/1000);
  lastFrame = now;
  if(arcadeScreen && document.body.classList.contains("arcade"))
    arcadeScreen(now,stage==="music" && !audio.paused && !audio.ended);
  paintBeat(elapsed);
  paintMeters(elapsed);
  if ((stage === "intro" || stage === "outro") && cueMetrics) {
    if (lastCueFrame !== undefined) {
      const gap = now-lastCueFrame;
      cueMetrics.intervals++;
      cueMetrics.totalMs += gap;
      cueMetrics.longestMs = Math.max(cueMetrics.longestMs,gap);
      if (gap > 50) cueMetrics.over50ms++;
      lastCueMetrics = cueMetrics;
    }
    lastCueFrame = now;
  }
  const nextArmAngle = armPosition(now);
  updateLeaningSleeve();
  if (pendingDedication && stage === "music" && !audio.paused && !audio.ended &&
      player.getMediaInformation()?.contentId === pendingDedication.contentId) {
    showDedication(pendingDedication);
    pendingDedication = null;
  }
  const armAngle = stage === "music" ? Math.round(nextArmAngle * 10) / 10 : nextArmAngle;
  if (armAngle !== lastPaintedArm) {
    element("arm").setAttribute("transform", "rotate(" + armAngle + ")");
    lastPaintedArm = armAngle;
  }
  lastArmAngle = nextArmAngle;
  paintCinema(armAngle,elapsed);
  if (stage === "music" || stage === "landed") applySleeveLighting();
  // Keep the platter's phase across media changes. Each Cast cue has its
  // own audio clock starting at zero, even when the platter is still turning.
  let speed = 0;
  if (stage === "music") speed = audio.paused && !audio.ended ? 0 : 1;
  // Cast swaps audio sources after the lead-in. Its transient media pause
  // is a buffer handoff; the platter has already reached playing speed.
  if (stage === "landed") speed = player.getPlayerState() === "PAUSED" ? 0 : 1;
  if (stage === "outro") speed = 1-ease((cueTime-1.14)/0.80);
  if (stage === "intro") speed = ease((cueTime-2.82)/0.42);
  spinPlatter(speed,elapsed);
  requestAnimationFrame(render);
  if (hearth && document.body.classList.contains("fireside")) hearth(now);
  if (rainyWindow && livingRoomEnabled && document.body.dataset.deck === "modern") rainyWindow(now);
}
// A sender can check the receiver's actual artwork and animation during device testing.
const statusChannel = "urn:x-cast:local.mp3android.vinyl.status";
receiver.addCustomMessageListener(statusChannel, event => {
  let request = event.data;
  if (typeof request === "string") {
    try { request = JSON.parse(request); } catch { return; }
  }
  if (request?.type !== "GET_STATUS") return;
  receiver.sendCustomMessage(statusChannel, event.senderId, {
    type: "VINYL_STATUS",
    time: audio.currentTime,
    paused: audio.paused,
    angle: platterSpin ? `rotate(${platterAngle()} 105 110)` : cover.getAttribute("transform"),
    artworkLoaded,
    dedicationVisible: !element("noteSleeve").hidden,
    bufferedCues,
    sound:activeSound ? soundContext.state : null,
    transition: lastCueMetrics
  });
});
receiver.addCustomMessageListener("urn:x-cast:local.mp3android.controls", event => {
  let message = event.data;
  if (typeof message === "string") {
    try { message = JSON.parse(message); } catch { return; }
  }
  if (message?.type !== "RESUME_PLAYBACK" || latestInvite?.welcome) return;
  const media = message.load?.media;
  const offset = message.positionSeconds;
  if (!media || !Number.isFinite(offset) || offset < 0 ||
      !["audio/mpeg","audio/flac"].includes(media.contentType)) return;
  let url;
  try { url = new URL(media.contentId); } catch { return; }
  if (url.protocol !== "http:" || !url.port || url.username || url.password ||
      !/^[0-9.]+$|^\[[0-9a-f:]+\]$/i.test(url.hostname) ||
      !/^\/[a-f0-9-]{36}\/audio$/i.test(url.pathname) ||
      (media.contentUrl && media.contentUrl !== media.contentId)) return;
  if (player.getMediaInformation()?.contentId === media.contentId) {
    const state = player.getPlayerState();
    if (state === "PLAYING" || state === "BUFFERING") return;
    if (state === "PAUSED" && audio.readyState >= 2) {
      player.play();
      return;
    }
  }
  const load = new cast.framework.messages.LoadRequestData();
  load.media = media;
  load.currentTime = offset;
  load.autoplay = true;
  player.load(load).catch(() => {});
});
receiver.start();
requestAnimationFrame(render);
