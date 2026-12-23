// Drawing for the free kick game: pitch, goal, the KICKS keeper (the same
// figure as /keeper), wall players, the kicker seen from behind, and the ball.
// Everything is drawn in canvas units (640 × 560) from the shared camera.
import { isChristmas, christmasPanel, drawSantaHat } from "../christmas-canvas";
import { VIEW, GOAL_W, GOAL_H, BALL_R, camera, project, wallHeight, jumpAt, takeoff, JUMP_TIME, WALL_GAP } from "./rules.js";

export type Pt = [number, number];
type Kick = ReturnType<typeof import("./rules.js").kicksFor>[number];
type Cam = ReturnType<typeof camera>;
export type Body = Record<"head" | "neck" | "shL" | "shR" | "elL" | "elR" | "haL" | "haR" | "hipL" | "hipR" | "knL" | "knR" | "ftL" | "ftR", Pt>;

export const KIT = { cream: "#f1ebdd", creamShade: "#ddd4c0", seam: "#b8ad96", olive: "#3f5128", oliveDark: "#2c3a1b" };
export const K = { navy: "#141b2d", red: "#e31b23", blue: "#1d3f9e", skin: "#e2b48c", hair: "#201a17", glove: "#f5f5f2" };

// The other team in the wall: slate shirts, navy shorts.
const OPP = { shirt: "#214465", shade: "#101d34", trim: "#fff5db", shorts: "#101e32" };
const UNIT = 0.0131; // metres per body unit (a figure is about 137 units tall)

const ease = (p: number) => 1 - (1 - p) ** 3;
export const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
export const mid = (a: Pt, b: Pt, f = 0.5): Pt => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
export const blend = (a: Body, b: Body, p: number) =>
	Object.fromEntries(Object.keys(a).map((k) => {
		const [ax, ay] = a[k as keyof Body], [bx, by] = b[k as keyof Body];
		return [k, [ax + (bx - ax) * p, ay + (by - ay) * p]];
	})) as Body;

// ----- poses (body units, hips at the origin, y down) -----
const READY: Body = { head: [0, -66], neck: [0, -54], shL: [-19, -47], shR: [19, -47], elL: [-30, -29], elR: [30, -29], haL: [-36, -12], haR: [36, -12],
	hipL: [-9, 0], hipR: [9, 0], knL: [-16, 29], knR: [16, 29], ftL: [-20, 59], ftR: [20, 59] };
const DIVE: Body = { head: [0, -67], neck: [0, -54], shL: [-15, -48], shR: [15, -48], elL: [-12, -73], elR: [12, -73], haL: [-8, -95], haR: [8, -95],
	hipL: [-8, 0], hipR: [8, 0], knL: [-5, 31], knR: [10, 27], ftL: [-7, 61], ftR: [19, 54] };
const JUMP: Body = { head: [0, -66], neck: [0, -54], shL: [-17, -48], shR: [17, -48], elL: [-25, -71], elR: [25, -71], haL: [-23, -93], haR: [23, -93],
	hipL: [-9, 0], hipR: [9, 0], knL: [-14, 24], knR: [14, 24], ftL: [-13, 52], ftR: [13, 52] };
// Wall: hands crossed low in front, feet together.
const WALL: Body = { head: [0, -66], neck: [0, -54], shL: [-18, -47], shR: [18, -47], elL: [-17, -26], elR: [17, -26], haL: [-3, -8], haR: [3, -6],
	hipL: [-8, 0], hipR: [8, 0], knL: [-9, 29], knR: [9, 29], ftL: [-10, 59], ftR: [10, 59] };
const WALL_UP: Body = { ...WALL, knL: [-11, 25], knR: [11, 25], ftL: [-9, 59], ftR: [9, 59] };
// Kicker, from behind (his right is screen right). Feet further away sit
// higher and shorter; a heel kicked up behind shows as a raised foot.
const STAND: Body = { head: [5, -66], neck: [4, -54], shL: [-14, -47], shR: [19, -45], elL: [-18, -24], elR: [24, -23], haL: [-17, -4], haR: [27, -3],
	hipL: [-9, 0], hipR: [9, 0], knL: [-8, 29], knR: [14, 28], ftL: [-9, 59], ftR: [18, 55] };
const RUN_A: Body = { head: [1, -66], neck: [1, -54], shL: [-16, -47], shR: [18, -47], elL: [-25, -30], elR: [19, -33], haL: [-26, -12], haR: [14, -20],
	hipL: [-9, 0], hipR: [9, 0], knL: [-9, 25], knR: [12, 31], ftL: [-10, 49], ftR: [15, 26] };
const RUN_B: Body = { head: [-1, -66], neck: [-1, -54], shL: [-18, -47], shR: [16, -47], elL: [-19, -33], elR: [25, -30], haL: [-14, -20], haR: [26, -12],
	hipL: [-9, 0], hipR: [9, 0], knL: [-12, 31], knR: [9, 25], ftL: [-15, 26], ftR: [10, 49] };
const PLANT: Body = { head: [-4, -64], neck: [-4, -52], shL: [-21, -45], shR: [14, -47], elL: [-36, -42], elR: [26, -30], haL: [-50, -38], haR: [30, -12],
	hipL: [-9, 0], hipR: [9, 0], knL: [-14, 29], knR: [15, 24], ftL: [-16, 58], ftR: [21, 6] };
const FOLLOW: Body = { head: [-5, -63], neck: [-5, -51], shL: [-22, -44], shR: [13, -47], elL: [-38, -44], elR: [24, -36], haL: [-52, -42], haR: [26, -18],
	hipL: [-9, 0], hipR: [9, 0], knL: [-14, 29], knR: [6, 16], ftL: [-16, 58], ftR: [3, 26] };
const CHEER: Body = { ...STAND, elL: [-27, -68], elR: [27, -68], haL: [-30, -90], haR: [30, -90] };
const HANDS_HEAD: Body = { ...STAND, elL: [-28, -66], elR: [28, -66], haL: [-9, -76], haR: [9, -76] };

export function makeDraw(ctx: CanvasRenderingContext2D) {
	const FACE = new Image(); FACE.src = "/keeper/face.webp";
	const CREST = new Image(); CREST.src = "/keeper/crest.webp";
	const ready = (img: HTMLImageElement) => img.complete && img.naturalWidth > 0;

	// Local contours follow the axis of each muscle group. Overlapping skin
	// at a joint shares the same palette and has no outline.
	function contour(d:string, fill:string | CanvasGradient) {
		ctx.fillStyle = fill; ctx.fill(new Path2D(d));
	}
	function volume(d:string, color:string, radius:number) {
		const g = ctx.createLinearGradient(-radius,0,radius,0);
		g.addColorStop(0,"#22132266"); g.addColorStop(.29,"#371f190d");
		g.addColorStop(.68,"#fff6dc1c"); g.addColorStop(1,"#22111d4a");
		const p = new Path2D(d);
		ctx.fillStyle=color; ctx.fill(p); ctx.fillStyle=g; ctx.fill(p);
	}
	function axis(a:Pt,b:Pt, length:number, draw:()=>void) {
		ctx.save(); ctx.translate(...a);
		ctx.rotate(Math.atan2(a[0]-b[0],b[1]-a[1]));
		ctx.scale(1,Math.hypot(a[0]-b[0],a[1]-b[1])/length);
		draw(); ctx.restore();
	}
	function arm(sh:Pt,el:Pt,ha:Pt,skin:string,shirt:string,keeper=false) {
		axis(sh,el,22,()=>{
			volume("M-5 9 Q-6 14 -4 22 Q0 29 4 22 Q5 16 5 9Z",keeper?shirt:skin,5);
			volume("M-6 13 Q-9 -5 -1 -5 Q7 -6 6 7 L6 14 Q0 12 -6 14Z",shirt,7);
			contour("M-6 12 Q0 10 6 12 L6 14 Q0 12 -6 14Z",shirt===OPP.shirt?"#40978b":KIT.olive);
		});
		axis(el,ha,20,()=>{
			volume("M-4 0 Q-4 -4 0 -4 Q5 -4 4 3 C5 8 2.5 13 2.5 19 L-2.6 19 C-3 13 -5.6 6 -4 0Z",keeper?shirt:skin,4.6);
			if (!keeper) {
				volume("M-2.5 17 Q-5 20 -4 23 L-3 22 Q-2 27 2 26 Q4 24 2.5 17Z",skin,4);
			}
		});
		if(keeper) drawGlove(mid(el,ha,.8),ha);
	}
	function leg(hip:Pt,knee:Pt,foot:Pt,sock:string,hoops:boolean,back=false,skin=K.skin) {
		axis(hip,knee,30,()=>{
			volume("M-7 0 Q-9 12 -6 24 L-5 31 Q0 37 5 31 C5 25 10 14 7 0Z",skin,8);
			contour("M-8 10 L8 11 L7 18 Q0 14 -8 15Z","#3e1e1844");
		});
		axis(knee,foot,30,()=>{
			volume("M-5 0 Q0 -4 5 0 L5.5 10 L-5.5 10Z",skin,6);
			volume("M-5.7 5 Q0 6 5.7 5 C7 16 3 17 3.7 30 L-3.6 30 C-3 21 -7 16 -5.7 5Z",sock,6);
			if(hoops) contour("M-5.7 6 Q0 7 5.7 6 V8 Q0 9 -5.7 8Z M-5.7 9 Q0 10 5.7 9 V10 Q0 11 -5.7 10Z",KIT.olive);
		});
		ctx.save(); ctx.translate(...foot); ctx.scale(foot[0]<0?-1:1,1);
		ctx.rotate(back?clamp((foot[1]-50)*.018,-.9,0):0);
		volume(back?"M-4 -4 Q0 -2 3 -5 L7 -3 Q10 4 -3 3 Q-5 1 -4 -4Z":"M-4 -5 Q1 -2 4 -5 Q6 -2 10 -1 Q15 3 8 3 L-4 3Z","#16202c",6);
		contour("M-4 1 Q0 2 8 0 L7 2 L6 2 V4 H4 V3 H0 V4 H-2 V3 H-4Z",back?"#ff8351":"#8dd8ca");
		ctx.restore();
	}
	function torsoPath(b:Body) {
		const [l,r,n]=[b.shL,b.shR,b.neck];
		const p=new Path2D();
		p.moveTo(n[0]-5,n[1]+1);
		p.bezierCurveTo(l[0]-4,l[1]-5,l[0]-4,l[1]-4,l[0],l[1]+12);
		p.bezierCurveTo(l[0]+3,-22,-17,-18,-16,-2);
		p.quadraticCurveTo(1,2,16,-2);
		p.bezierCurveTo(17,-17,r[0]-3,-23,r[0],r[1]+12);
		p.bezierCurveTo(r[0]+4,r[1]-4,r[0]+4,r[1]-5,n[0]+5,n[1]+1);
		p.closePath(); return p;
	}
	function folds() {
		contour("M-21 -40 L-10 -24 L-17 -30 L-11 -13 L-24 -10Z M-17 -3 L9 -9 L-12 -7 L-4 -11 L-18 -9Z M20 -35 L9 -14 L16 -22 L11 -7 L20 -9Z","#37292220");
		contour("M-16 -12 L5 -14 L-11 -11Z M3 -5 L16 -9 L13 -6Z","#ffffff32");
	}
	function shorts(b:Body,fill:string,edge:string) {
		const hemL=mid(b.hipL,b.knL,.46), hemR=mid(b.hipR,b.knR,.46);
		contour("M-16 -6 H16 L13 7 Q0 11 -13 7Z",fill);
		for(const [h,k] of [[b.hipL,b.knL],[b.hipR,b.knR]]) axis(h,k,30,()=>{
			volume("M-7 -5 H7 Q9 3 9 14 Q0 16 -9 14 Q-9 1 -7 -5Z",fill,9);
			contour("M-8 13 L-3 1 L-5 12 L1 8 L-4 14Z",edge);
			contour("M5 -2 L7 13 L6 13Z","#ffffff42");
		});
		return {hemL,hemR};
	}
	function plainHead(b:Body,hair:string,skin:string,back=false,cut=0) {
		ctx.save(); ctx.translate(...b.neck);
		volume("M-5 -8 H5 L6 3 Q0 8 -6 3Z",skin,6);
		contour("M-5 -7 L6 -5 L4 2 L-5 -1Z","#5125195d");
		contour("M-8 2 Q0 7 8 2 Q0 12 -8 2",back?KIT.olive:OPP.trim);
		ctx.restore();
		ctx.save(); ctx.translate(...b.head); ctx.rotate((b.shR[1]-b.shL[1])*.026+(cut%2?-.05:.04));
		volume("M-9 0 Q-13 -4 -11 3 L-8 5 L-6 9 Q0 15 6 9 L9 4 Q12 4 11 -1 L9 0 C12 -17 -11 -17 -9 0Z",skin,10);
		if(back) {
			volume("M-9 2 C-14 -10 -6 -14 1 -13 Q13 -13 9 2 L7 3 L6 8 Q1 7 -5 9 L-8 3Z",hair,10);
			contour("M-8 2 Q2 6 8 1 L6 8 Q1 7 -5 9Z","#90674858");
			contour("M-10 -2 Q-12 -14 1 -14 L-1 -12 Q7 -15 11 -9 L9 -9 L10 -4 Q4 0 -10 -2",hair);
			contour("M-10 -6 Q-7 -13 4 -12 Q-4 -11 -10 -6 M-7 -6 Q0 -12 9 -9 Q1 -10 -7 -6 M-6 -3 Q0 -7 7 -6Z","#f3d8b121");
		} else {
			volume(["M-9 2 Q-14 -15 2 -13 Q13 -13 9 2 L7 -6 Q-2 -2 -7 -4Z","M-9 2 Q-15 -8 -9 -10 Q-8 -15 -3 -13 Q2 -17 7 -12 Q14 -10 9 1 L7 -4 Q3 -3 1 -6 Q-3 -2 -8 -5Z","M-9 2 Q-12 -13 0 -12 Q12 -13 9 2 L7 -6 Q0 -8 -7 -6Z","M-9 1 Q-11 -11 -6 -11 Q5 -17 11 -7 L9 1 L7 -4 L-3 -7 L-7 -3Z"][cut%4],hair,10);
			contour("M-7 -1 Q-5 -3 -1 0 L-6 0Z M1 0 Q5 -3 7 -1 L6 0Z M-6 1 L-2 1 Q-4 3 -6 1 M2 1 L6 1 Q4 3 2 1",hair);
			contour("M0 0 L-1 5 L2 5Z M-3 7 Q0 6 3 7 Q0 8 -3 7","#713626aa");
			if(cut===2) contour("M-9 2 Q0 15 9 2 L6 10 Q0 16 -6 10Z","#342521aa");
		}
		ctx.restore();
	}
	// ---------- scene ----------
	// The stands stay soft and still behind the players, including in replay.
	const stands=document.createElement("canvas");
	stands.width=320; stands.height=65;
	const crowd=stands.getContext("2d")!;
	let seed=873;
	const random=()=>((seed=Math.imul(seed,1664525)+1013904223)>>>0)/4294967296;
	crowd.fillStyle="#304554"; crowd.fillRect(0,0,320,65);
	for(let row=0;row<9;row++){
		for(let x=-3;x<324;x+=5){
			if((x+row*.7)%90<8) continue;
			const y=row*7+random()*4, xx=x+random()*2;
			crowd.fillStyle=["#b58976","#ead0bc","#715349"][Math.floor(random()*3)];
			crowd.beginPath(); crowd.arc(xx,y,1.75,0,Math.PI*2); crowd.fill();
			crowd.fillStyle=["#233041","#e0dbcd","#82907b","#782e28","#294779","#404d56"][Math.floor(random()*6)];
			crowd.beginPath(); crowd.ellipse(xx,y+5,3,3.8,0,0,Math.PI*2); crowd.fill();
		}
	}
	crowd.fillStyle="#c7d5da57";crowd.fillRect(0,0,320,65);

	function scene(kick: Kick, netFlash: number, hit?: number[]) {
		const cam = camera(kick);
		const P = (x: number, y: number, z: number) => project(cam, x, y, z);
		const sky = ctx.createLinearGradient(0, 0, 0, 180);
		sky.addColorStop(0, "#c2d6dc"); sky.addColorStop(1, "#f7f6f2");
		ctx.fillStyle = sky; ctx.fillRect(0, 0, VIEW.w, VIEW.h);
		// grass from the far boards to the camera, with mowing bands every 2 m
		const far = P(0, 0, -4)[1];
		ctx.fillStyle = "#3f5128"; ctx.fillRect(0, far, VIEW.w, VIEW.h - far);
		for (let z = -4; z < cam.z - 1; z += 4) {
			const a = P(0, 0, z)[1], b = P(0, 0, Math.min(z + 2, cam.z - 1))[1];
			ctx.fillStyle = "#4a5f30"; ctx.fillRect(0, a, VIEW.w, b - a);
		}
		// KICKS boards behind the goal
		const [, bt] = P(0, 0.9, -3.5), [, bb, bk] = P(0, 0, -3.5);
		ctx.fillStyle="#4b626c";ctx.fillRect(0,bt-109,640,110);
		ctx.drawImage(stands,0,bt-102,640,103);
		ctx.fillStyle="#f6f5ea";ctx.fillRect(0,bt-107,640,2);
		const haze=ctx.createLinearGradient(0,bt-110,0,bt);
		haze.addColorStop(0,"#eef2ee88");haze.addColorStop(1,"#33465022");
		ctx.fillStyle=haze; ctx.fillRect(0,bt-110,640,110);
		const turf=ctx.createRadialGradient(320,310,50,320,360,407);
		turf.addColorStop(0,"#89bc502b"); turf.addColorStop(1,"#0b292960");
		ctx.fillStyle=turf;ctx.fillRect(0,bb,640,560-bb);
		ctx.fillStyle = K.navy; ctx.fillRect(0, bt, VIEW.w, bb - bt);
		ctx.fillStyle = K.red; ctx.fillRect(0, bb - 3, VIEW.w, 1.5);
		ctx.fillStyle = K.blue; ctx.fillRect(0, bb - 1.5, VIEW.w, 1.5);
		const fs = Math.max(9, bk * 0.42);
		ctx.font = `800 ${fs}px -apple-system, 'Segoe UI', sans-serif`; ctx.textBaseline = "middle"; ctx.textAlign = "center";
		const step = bk * 2.6;
		for (let x = (P(0, 0, -3.5)[0] % step) - step, i = 0; x < VIEW.w + step; x += step, i++) {
			ctx.fillStyle = "#ffffff"; ctx.fillText("KICKS", x, (bt + bb) / 2);
			ctx.fillStyle = i % 2 ? K.red : K.blue; ctx.beginPath(); ctx.arc(x + step / 2, (bt + bb) / 2, fs * 0.2, 0, Math.PI * 2); ctx.fill();
		}
		// lines: goal line and the futsal penalty area (6 m arcs), drawn on the ground
		ctx.strokeStyle = "rgba(255,255,255,0.8)"; ctx.lineWidth = 2.5; ctx.lineCap = "round";
		const line = (pts: [number, number][]) => { ctx.beginPath(); pts.forEach(([x, z], i) => { const [sx, sy] = P(x, 0, z); ctx[i ? "lineTo" : "moveTo"](sx, sy); }); ctx.stroke(); };
		line([[-12, 0], [12, 0]]);
		const arc = (sign: number) => Array.from({ length: 16 }, (_, i) => { const a = (i / 15) * Math.PI / 2; return [sign * (0.8 + 6 * Math.sin(a)), 6 * Math.cos(a)] as [number, number]; });
		line([...arc(-1).reverse(), ...arc(1)]);
		// the spot where the ball sits
		const [sx, sy, sk] = P(kick.x0, 0, kick.D);
		ctx.fillStyle = "rgba(255,255,255,0.75)"; ctx.beginPath(); ctx.ellipse(sx, sy, sk * 0.1, sk * 0.035, 0, 0, Math.PI * 2); ctx.fill();

		// goal: net box, posts and bar
		const h = GOAL_W / 2, depth = 0.9;
		const c = {
			fl: P(-h, 0, 0), fr: P(h, 0, 0), tl: P(-h, GOAL_H, 0), tr: P(h, GOAL_H, 0),
			bl: P(-h, 0, -depth), br: P(h, 0, -depth), btl: P(-h, GOAL_H * 0.85, -depth), btr: P(h, GOAL_H * 0.85, -depth),
		};
		const quad = (pts: number[][], fill: string) => { ctx.fillStyle = fill; ctx.beginPath(); pts.forEach((p, i) => ctx[i ? "lineTo" : "moveTo"](p[0], p[1])); ctx.closePath(); ctx.fill(); };
		quad([c.btl, c.btr, c.br, c.bl], "#d3dac8");
		quad([c.tl, c.btl, c.bl, c.fl], "#c9d1bd");
		quad([c.tr, c.btr, c.br, c.fr], "#c9d1bd");
		quad([c.tl, c.tr, c.btr, c.btl], "#dfe4d6");
		if (netFlash > 0) quad([c.btl, c.btr, c.br, c.bl], `rgba(20,27,45,${0.18 * netFlash})`);
		ctx.strokeStyle = "rgba(20,27,45,0.14)"; ctx.lineWidth = 1;
		ctx.beginPath();
		// The mesh yields at the impact, then springs back against its anchors.
		const knot = (x: number, y: number) => {
			if (!hit || !netFlash) return P(x, y, -depth);
			const d = Math.hypot(x - hit[0], y - hit[1]);
			const wave = Math.sin((1 - netFlash) * 9 - d * 1.8);
			const pull = netFlash * Math.exp(-d * 1.7) * wave;
			return P(x + (hit[0] - x) * pull * 0.28, y + (hit[1] - y) * pull * 0.28, -depth - pull * 1.2);
		};
		for (let col = 0; col <= 20; col++) {
			for (let row = 0; row <= 12; row++) {
				const [x, y] = knot(-h + col * 0.15, row * GOAL_H * 0.85 / 12);
				if (row) ctx.lineTo(x, y); else ctx.moveTo(x, y);
			}
		}
		for (let row = 0; row <= 12; row++) {
			for (let col = 0; col <= 20; col++) {
				const [x, y] = knot(-h + col * 0.15, row * GOAL_H * 0.85 / 12);
				if (col) ctx.lineTo(x, y); else ctx.moveTo(x, y);
			}
		}
		ctx.stroke();
		const k0 = c.fl[2];
		ctx.lineJoin = "round"; ctx.lineCap = "butt";
		ctx.strokeStyle = "rgba(20,27,45,0.25)"; ctx.lineWidth = k0 * 0.1;
		ctx.beginPath(); ctx.moveTo(c.fl[0] + 2, c.fl[1]); ctx.lineTo(c.tl[0] + 2, c.tl[1] + 2); ctx.lineTo(c.tr[0] + 2, c.tr[1] + 2); ctx.lineTo(c.fr[0] + 2, c.fr[1]); ctx.stroke();
		ctx.strokeStyle = "#ffffff"; ctx.lineWidth = k0 * 0.08;
		ctx.beginPath(); ctx.moveTo(c.fl[0], c.fl[1]); ctx.lineTo(c.tl[0], c.tl[1]); ctx.lineTo(c.tr[0], c.tr[1]); ctx.lineTo(c.fr[0], c.fr[1]); ctx.stroke();
	}

	// ---------- keeper (same figure and kit as /keeper) ----------
	type Pose = { x: number; y: number; angle: number; body: Body; lift: number; scale: number; ground: number };
	// home: where the hips are at rest. target: where the gloves go (null = ready).
	function keeperPose(kick: Kick, target: Pt | null, p: number, now: number, fall = 0, shift = 0, mode = "", set = 0): Pose {
		const [gx, gy, k] = project(camera(kick), kick.keeper.x, 0, 0);
		const scale = k * UNIT, homeY = gy - 59 * scale;
		const setX = gx + shift * k;
		const brace: Body = { ...READY, elL:[-35,-34], elR:[35,-34], haL:[-45,-21], haR:[45,-21],
			knL:[-22,23], knR:[22,23], ftL:[-24,51], ftR:[24,51] };
		if (!target) {
			const ready = blend(READY, brace, set);
			const weight = Math.sin(now/365)*(1-set);
			ready.knL[0]+=3*weight; ready.knR[0]+=3*weight;
			ready.ftL[0]-=shift/UNIT; ready.ftR[0]-=shift/UNIT;
			ready.ftL[1]-=3*Math.max(0,weight); ready.ftR[1]+=3*Math.min(0,weight);
			ready.haL[1]+=4*weight; ready.haR[1]-=4*weight;
			ready.shL[1]+=2*weight; ready.shR[1]-=2*weight;
			const signal = Math.max(0, Math.sin(now / 740)) ** 4 * (1 - set);
			const guide: Body = kick.side > 0 ? { ...ready, elR:[39,-46], haR:[61,-54] } : { ...ready, elL:[-39,-46], haL:[-61,-54] };
			return { x: setX, y: homeY + (8 * set + Math.sin(now / 180) * (1 - set)) * scale, angle: 0,
				body: blend(ready, guide, signal), lift: 0, scale, ground: gy };
		}

		const dx = (target[0] - gx) / scale;
		const height = (gy - target[1]) / scale;
		const e = p * p * (3 - 2 * p);
		const side = Math.sign(dx);
		const f = fall * fall;
		// Near the body, step across and scoop low balls or raise both hands.
		if (Math.abs(dx) < 56 && mode !== "lowDive" && mode !== "dive") {
			const hip = clamp(height + 16, 25, 66);
			const hand = hip - height;
			const crouch = clamp((48 - height) / 40);
			const spread = mode === "punch" ? 4 : 7;
			const pose: Body = {
				...(height > 120 ? JUMP : READY),
				head: [0, -66 + 21 * crouch], neck: [0, -54 + 21 * crouch],
				shL: [-19, -47 + 21 * crouch], shR: [19, -47 + 21 * crouch],
				haL: [-spread, hand], haR: [spread, hand],
				elL: [-25, (hand - 45) / 2], elR: [25, (hand - 45) / 2],
				knL: [-24, hip / 2], knR: [24, hip / 2], ftL: [-20, Math.min(59, hip)], ftR: [20, Math.min(59, hip)],
			};
			pose.knL[0]-=6*crouch; pose.knR[1]+=12*crouch;
			pose.ftR[0]+=12*crouch; pose.ftL[0]-=7*crouch;
			if(height>110) {
				// Raise the hands in front of the forehead, with the head off the ball line.
				pose.head[0]=-7*(side||1); pose.neck[0]=pose.head[0]*.55;
				pose.elL[0]=-29; pose.elR[0]=29;
			}
			const held = mode === "catch" || mode === "scoop";
			const move = e * (1 - f);
			const body = blend(brace, pose, move);
			// One foot leads the shuffle, then the other closes the gap.
			const stride = Math.sin(Math.PI*p)*(1-f);
			const front = dx>0 ? body.ftR : body.ftL;
			const trail = dx>0 ? body.ftL : body.ftR;
			front[0]+=dx*.26*stride; front[1]-=7*stride;
			trail[0]-=dx*.34*stride;
			body.head[0]+=side*stride*5;
			body.neck[0]+=side*stride*3;
			if (held) {
				body.haL = mid(body.haL, [-7,-24], f); body.haR = mid(body.haR, [7,-24], f);
				body.elL = mid(body.elL, [-24,-16], f); body.elR = mid(body.elR, [24,-16], f);
			}
			return { x: setX + (target[0] - setX) * e, y: homeY + (8 + (51 - hip) * move) * scale,
				angle: 0, body, lift: 0, scale, ground: gy };
		}
		// The lead glove, rather than the middle of the torso, meets the shot.
		// Short dives keep the elbow bent. The trailing hand follows the shoulder.
		const low = height < 44;
		const span = clamp(Math.abs(dx)*.73,46,86);
		const up = clamp(height - (low?25:50),-18,Math.sqrt(98**2-span**2));
		const reach = Math.hypot(span,up);
		const offset = clamp(82-reach,14,36);
		const extension = Math.sqrt(reach**2-offset**2);
		const tilt = side*(Math.atan2(span,up)-Math.asin(offset/reach));
		const step = clamp(p/.26);
		const spring = Math.sin(step*Math.PI);
		const fly = clamp((p-.16)/.84);
		const travel = fly*fly*(3-2*fly);
		const slide = 1-(1-fall)**2;
		const arc = Math.sin(fly*Math.PI);
		const angle = tilt*travel + side*.14*spring + (side*1.47-tilt)*slide;
		const root = height-up;
		const h = 51 - 7*spring + (root-51)*travel + (low?3:13)*arc + (21-root)*f;
		const x = setX + scale*side*(6*step+(Math.abs(dx)-span-6)*travel + 9*slide);
		const lead: Body = {...DIVE,
			head:[-4,-65], neck:[-2,-54],
			elR:[31+(95-extension)*.14,-47-(extension-47)*.46], haR:[offset,-extension],
			elL:extension<67?[-17,-24]:[-32,-63], haL:extension<67?[4,-26]:mode==="tip"?[-40,-76]:[-14,-Math.max(72,extension-8)],
			knL:[-18,27],ftL:[-32,51],knR:[14,29],ftR:[6,56]};
		const land: Body = {...lead,elR:[14,-60],haR:[16,-82],elL:[-28,-39],haL:[-8,-29],
			knL:[-8,27],ftL:[-16,51],knR:[15,24],ftR:[14,52]};
		const pose = blend(lead,land,slide);
		if(side<0) {
			for(const pair of ["sh","el","ha","hip","kn","ft"] as const) {
				const a=pose[`${pair}L`], b=pose[`${pair}R`];
				pose[`${pair}L`]=[-b[0],b[1]]; pose[`${pair}R`]=[-a[0],a[1]];
			}
			pose.head[0]*=-1; pose.neck[0]*=-1;
		}
		const body=blend(brace,pose,travel);
		for(const d of [-1,1]) {
			const key=d<0?"ftL":"ftR";
			const a=body[key], c=Math.cos(angle), s=Math.sin(angle);
			const release=clamp((p-(d===side?.35:.17))/.39);
			const fx=(d*24-(x-setX)/scale)*(1-release)+(a[0]*c-a[1]*s)*release;
			const fy=Math.min(h,h*(1-release)+(a[0]*s+a[1]*c)*release);
			body[key]=[fx*c+fy*s,fy*c-fx*s];
		}
		return {x,y:gy-h*scale,angle,body,lift:travel*(1-f),scale,ground:gy};
	}
	function gloves(k: Pose): Pt {
		const w = ([x, y]: Pt): Pt => { x *= k.scale; y *= k.scale; return [k.x + x * Math.cos(k.angle) - y * Math.sin(k.angle), k.y + x * Math.sin(k.angle) + y * Math.cos(k.angle)]; };
		const l = w(k.body.haL), r = w(k.body.haR);
		return [(l[0] + r[0]) / 2, (l[1] + r[1]) / 2];
	}
	function drawGlove(wrist: Pt, hand: Pt) {
		const angle = Math.atan2(hand[1] - wrist[1], hand[0] - wrist[0]);
		ctx.save();
		ctx.translate(...hand); ctx.rotate(angle);
		if(hand[0]<0)ctx.scale(1,-1);
		const pad=new Path2D("M-6 -5 Q-1 -7 8 -6 Q11 -5 9 -3 Q12 -2 10 0 Q11 2 9 3 Q10 6 5 6 L1 6 Q2 10 -2 9 L-7 5Z");
		ctx.fillStyle=K.glove; ctx.strokeStyle="#2c384b"; ctx.lineWidth=.85;
		ctx.fill(pad); ctx.stroke(pad);
		contour("M-7 -5 H-3 V5 H-7Z", KIT.olive);
		contour("M9 -3 L1 -2 L9 -2Z M10 0 L0 1 L9 1Z M9 3 L1 4 L9 4Z","#738078");
		contour("M-1 -4 L5 -1 L-1 2 L2 -1Z",KIT.olive);
		ctx.restore();
	}
	function keeper(k: Pose) {
		const b = k.body;
		ctx.fillStyle = `rgba(20,27,45,${0.22 - 0.12 * k.lift})`;
		ctx.beginPath(); ctx.ellipse(k.x, k.ground + 1, (30 + 16 * Math.abs(Math.sin(k.angle))) * k.scale, 5 * k.scale, 0, 0, Math.PI * 2); ctx.fill();
		ctx.save();
		ctx.translate(k.x, k.y); ctx.rotate(k.angle); ctx.scale(k.scale, k.scale);
		for (const [hip, knee, foot] of [[b.hipL, b.knL, b.ftL], [b.hipR, b.knR, b.ftR]] as Pt[][]) leg(hip, knee, foot, "#ffffff", true);
		const { hemL } = shorts(b, KIT.olive, KIT.oliveDark);
		if (ready(CREST)) { const c = mid(b.hipL, hemL, 0.62); ctx.drawImage(CREST, c[0] - 1.5, c[1] - 3, 5, 5); }
		const torso = torsoPath(b);
		const shade = ctx.createLinearGradient(b.shL[0] - 6, 0, b.shR[0] + 6, 0);
		shade.addColorStop(0, "#fbf7ee"); shade.addColorStop(0.55, KIT.cream); shade.addColorStop(1, KIT.creamShade);
		ctx.fillStyle = shade; ctx.fill(torso);
		ctx.save(); ctx.clip(torso); folds();
		const chestY = b.shL[1] + 9, chestX = (b.shL[0] + b.shR[0]) / 2;
		ctx.fillStyle = KIT.olive; ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
		ctx.font = "italic 900 6px system-ui, sans-serif"; ctx.fillText("K", chestX - 9, chestY + 1);
		if (ready(CREST)) ctx.drawImage(CREST, chestX + 5, chestY - 5, 7, 7);
		ctx.font = "900 10px system-ui, sans-serif"; ctx.fillText("KICKS", chestX, chestY + 13, 32);
		ctx.restore();

		for (const [sh, el, ha] of [[b.shL, b.elL, b.haL], [b.shR, b.elR, b.haR]] as Pt[][]) {
			arm(sh,el,ha,K.skin,KIT.cream,true);
		}
		axis(b.neck,b.head,12,()=>volume("M-5 -6 H5 V9 H-5Z",K.skin,5));
		ctx.strokeStyle = KIT.olive; ctx.lineWidth = 2.2; ctx.lineJoin = "miter";
		ctx.beginPath(); ctx.moveTo(b.neck[0] - 6, b.neck[1] + 3.5); ctx.lineTo(b.neck[0], b.neck[1] + 10); ctx.lineTo(b.neck[0] + 6, b.neck[1] + 3.5); ctx.stroke();
		if (ready(FACE)) {
			const h = 28, w = h * FACE.naturalWidth / FACE.naturalHeight, chin = b.neck[1] + 4;
			ctx.save(); ctx.shadowColor = "rgba(20,27,45,0.45)"; ctx.shadowBlur = 3;
			ctx.drawImage(FACE, b.head[0] - w / 2, chin - h, w, h);
			ctx.restore();
			if (isChristmas()) drawSantaHat(ctx, b.head[0] - 1, chin - h + 6, w * 0.92, -0.2);
		} else plainHead(b, K.hair, K.skin);
		ctx.restore();
	}

	// ---------- wall players ----------
	const LOOKS = [["#201a17", "#e2b48c"], ["#3b2a1e", "#c99a72"], ["#0f0d0c", "#f0c7a2"], ["#5a3d24", "#d8a67c"], ["#151515", "#b98563"]];
	function wallMan(kick: Kick, i: number, t: number, now: number, hitAge: number) {
		const cam = camera(kick);
		const [gx, gy, k] = project(cam, kick.wall[i], 0, kick.D - WALL_GAP);
		const lift = jumpAt(kick, t, i);
		const dt = t - takeoff(kick, i);
		const squat = kick.jump ? Math.max(0, 1 - Math.abs(dt + 0.09) / 0.09,
			0.7 * (1 - Math.abs(dt - JUMP_TIME - 0.06) / 0.06)) : 0;
		const recoil = hitAge >= 0 ? Math.sin(Math.PI * clamp(hitAge / 0.45)) : 0;
		const s = k * wallHeight(i) / 140;
		const side = i % 2 ? -1 : 1;
		const sway = 2.1 * Math.sin(now / 460 + i * 2) * clamp(-t * 3);
		const b = blend(WALL, WALL_UP, clamp(lift / 0.32));
		const bend = 9 * squat + 5 * recoil;
		b.ftL[1] -= bend; b.ftR[1] -= bend;
		b.knL[0] -= bend * 0.6; b.knR[0] += bend * 0.6;
		b.knL[1] -= bend / 2; b.knR[1] -= bend / 2;
		const lean = sway + side * (7 * recoil + 1.4 * squat);
		for (const joint of ["head","neck","shL","shR","elL","elR","haL","haR"] as const) b[joint][0] += lean;
		b.head[0] += lean * 0.6; b.head[1] += recoil * 4;
		const guard=clamp(.18 + squat*.32 + recoil*.5 + lift);
		b.shL[0]+=2; b.shR[0]-=2;
		b.shL[1]+=side*1.5; b.shR[1]-=side*1.5;
		b.elL=[lean-15,-23-guard*5]; b.elR=[lean+15,-24-guard*6];
		b.haL=[lean+1,-5-guard*9]; b.haR=[lean-2,-4-guard*10];
		if(i%2) b.haL=[lean+1,-36-guard*9];
		if(i===2) b.haR=[lean-3,-38-guard*7];
		b.knL[0]+=side*2; b.knR[0]+=side*2;
		b.ftL[0]-=i%2?2:0; b.ftR[0]+=i%2?0:2;
		// Tuck the chin and turn a shoulder into an incoming strike.
		b.shL[1] -= recoil * 6; b.shR[1] += recoil * 4;
		const [hair, skin] = LOOKS[i % LOOKS.length];
		ctx.save();
		ctx.fillStyle = 'rgba(10,25,18,0.23)';
		ctx.beginPath(); ctx.ellipse(gx + 5, gy, 21 * s, 4 * s, -0.08, 0, Math.PI * 2); ctx.fill();
		ctx.translate(gx, gy - k * lift - b.ftL[1] * s); ctx.scale(s * [.94,1,.91,.97][i], s);
		for (const [hip, knee, foot] of [[b.hipL, b.knL, b.ftL], [b.hipR, b.knR, b.ftR]] as Pt[][]) leg(hip, knee, foot, OPP.shorts, false, false, skin);
		shorts(b, OPP.shorts, "#0d1220");
		const torso = torsoPath(b);
		const shade = ctx.createLinearGradient(b.shL[0], 0, b.shR[0], 0);
		shade.addColorStop(0, OPP.shade); shade.addColorStop(0.48, OPP.shirt); shade.addColorStop(1, OPP.shade);
		ctx.fillStyle = shade; ctx.fill(torso);
		ctx.save(); ctx.clip(torso); folds();
		ctx.fillStyle = "#34867e"; ctx.fillRect(-30, -47, 60, 5);
		ctx.fillStyle = "#ebc56e"; ctx.fillRect(-30, -42, 60, 1.5);
		ctx.fillStyle = "#ffffff14";
		for (let j = -25; j < 28; j += 6) ctx.fillRect(j, -40, 2, 35);
		ctx.restore();
		ctx.fillStyle = OPP.trim; ctx.font = "800 12px system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
		ctx.fillText(String([4,7,8,5][i]), lean * 0.75, -33);
		for (const [sh, el, ha] of [[b.shL, b.elL, b.haL], [b.shR, b.elR, b.haR]] as Pt[][]) {
			arm(sh,el,ha,skin,OPP.shirt);
		}
		ctx.strokeStyle = OPP.trim; ctx.lineWidth = 1.6;
		ctx.beginPath(); ctx.arc(b.neck[0], b.neck[1] + 2, 5, 0.15 * Math.PI, 0.85 * Math.PI); ctx.stroke();
		plainHead(b, hair, skin, false, i);
		ctx.restore();
	}

	// ---------- kicker, from behind ----------
	const KICKER_CHEAT = 0.59;
	function kicker(kick: Kick, phase: number, strikeAt: number, after: "cheer" | "sad" | null,
		afterFor: number, shot: { curl: number; ground: boolean; power: number } | null, now: number) {
		const cam = camera(kick);
		const [bx, by, k] = project(cam, kick.x0, 0, kick.D);
		const s = k * UNIT * KICKER_CHEAT;
		const u = clamp(phase / strikeAt);
		const since = phase - strikeAt;
		const follow = ease(clamp(since / 165));
		const settle = ease(clamp((since - 165) / 255));
		const bend = clamp((shot?.curl ?? 0) * 5, -1, 1);
		const power = shot?.power ?? 0.5;
		const backswing: Body = { ...PLANT, knR: [16,27], ftR:[26, 9], haL:[-52,-49] };
		// Plant to the left of the ball. At impact the boot meets the visible ball centre.
		const strike: Body = { ...PLANT, ftL:[-6,59], knL:[-12,29], knR:[13,22], ftR:[19,49] };
		const finish: Body = { ...FOLLOW, ftL:[-6,59], knL:[-12,29], knR:[6 - bend * 11, 16],
			ftR:[6 - bend * 24, shot?.ground ? 37 : 21 - 13 * power], haR:[31,-22 + bend * 12] };
		const at = (start: number, end: number) => {
			const f = clamp((u - start) / (end - start)); return f * f * (3 - 2 * f);
		};
		let b = blend(STAND, RUN_A, at(0, 0.27));
		b = blend(b, RUN_B, at(0.27, 0.56));
		b = blend(b, backswing, at(0.56, 0.81));
		b = blend(b, strike, at(0.81, 1));
		b = blend(blend(b, finish, follow), STAND, settle);
		const reaction = after ? ease(clamp(afterFor / 300)) : 0;
		if (after) b = blend(b, after === "cheer" ? CHEER : HANDS_HEAD, reaction);
		const lean = (Math.sin(now / 510) * 1.8 * (1 - u) - bend * 10 * at(0.58, 1) * (1 - settle)) * (1 - reaction);
		for (const key of ["head","neck","shL","shR","elL","elR","haL","haR"] as const) b[key][0] += lean;
		const start = Math.max(50, bx - 152);
		const gx = start + (bx - 19 * s - start) * (.08*at(0,.25)+.48*at(.13,.62)+.44*at(.49,.91)) + 9 * settle;
		const gy = by + (1-u)*6 - 14*settle;
		// Keep the support boot planted while the hips travel past it.
		b.ftL[0] += (start-gx)/s*(1-at(.15,.36));
		if(u>.55) b.ftL=mid(b.ftL,[(bx-gx)/s-25,59],at(.55,.79)*(1-settle));
		b.ftR[0] += ((start+(bx-19*s-start)*.56-gx)/s)*at(.28,.49)*(1-at(.56,.76));
		const twist=Math.sin(Math.PI*u)*7+follow*(1-settle)*6;
		b.shL[1]-=twist*.5; b.shR[1]+=twist*.4;
		b.head[0]+=twist; b.neck[0]+=twist*.65;
		b.head[1]+=twist*.7;
		const stride=at(.08,.27)*(1-at(.27,.52))-at(.32,.51)*(1-at(.51,.75));
		b.elR[0]+=stride*9; b.haR[0]+=stride*15; b.haR[1]-=Math.abs(stride)*10;
		b.elL[0]+=stride*7; b.haL[0]+=stride*10; b.haL[1]-=Math.abs(stride)*11;
		b.ftR[1]+=10*at(.32,.52)*(1-at(.56,.68));
		const bob = Math.sin(Math.PI * 2 * u) ** 2 * 3 * s * (1-at(.64,.8)) + (after === "cheer" ? 14 * Math.sin(clamp(afterFor / 430) * Math.PI) : 0);
		ctx.fillStyle = "rgba(20,27,45,0.25)";
		ctx.beginPath(); ctx.ellipse(gx + 6, gy, 28 * s, 5 * s, -0.08, 0, Math.PI * 2); ctx.fill();
		ctx.save();
		ctx.translate(gx, gy - 59 * s - bob); ctx.scale(s, s);
		// the right leg is behind the body while it swings through
		const swingThrough = phase >= strikeAt && phase < strikeAt + 600;
		const legs = [[b.hipL, b.knL, b.ftL], [b.hipR, b.knR, b.ftR]] as Pt[][];
		if (swingThrough) leg(legs[1][0], legs[1][1], legs[1][2], "#ffffff", true, true);
		leg(legs[0][0], legs[0][1], legs[0][2], "#ffffff", true, true);
		if (!swingThrough) leg(legs[1][0], legs[1][1], legs[1][2], "#ffffff", true, true);
		shorts(b, KIT.olive, KIT.oliveDark);
		// Draw both sleeves under the jersey. A single yoke bridges the
		// shoulder caps, following the slope of the back through the swing.
		arm(b.shL,b.elL,b.haL,K.skin,KIT.cream);
		arm(b.shR,b.elR,b.haR,K.skin,KIT.cream);
		const [l,r,n]=[b.shL,b.shR,b.neck];
		const torso=new Path2D();
		torso.moveTo(n[0]-5,n[1]+1);
		torso.bezierCurveTo(l[0]+1,l[1]-5,l[0]-6,l[1]-6,l[0]-5,l[1]+2);
		torso.bezierCurveTo(l[0]-3,l[1]+9,-14,-20,-16,-2);
		torso.quadraticCurveTo(1,2,16,-2);
		torso.bezierCurveTo(15,-21,r[0]+3,r[1]+8,r[0]+5,r[1]+2);
		torso.bezierCurveTo(r[0]+6,r[1]-6,r[0]-2,r[1]-5,n[0]+5,n[1]+1);
		torso.closePath();
		const shade=ctx.createLinearGradient(l[0]-5,0,r[0]+5,0);
		shade.addColorStop(0,"#ded6c5"); shade.addColorStop(.23,KIT.cream);
		shade.addColorStop(.7,"#fbf7ee"); shade.addColorStop(1,"#e4dcca");
		ctx.fillStyle=shade; ctx.fill(torso);
		ctx.save(); ctx.clip(torso);
		const cx=(l[0]+r[0])/2, cy=(l[1]+r[1])/2;
		ctx.translate(cx,cy); ctx.rotate(Math.atan2(r[1]-l[1],r[0]-l[0])*.7);
		contour("M-20 4 Q-11 6 -7 17 Q-12 10 -16 11Z M19 5 Q12 7 10 15 L16 10Z M-16 38 L8 36 L-13 41Z","#704e2b20");
		contour("M-16 0 Q-6 5 13 1 Q0 7 -16 0Z","#ffffff61");
		ctx.fillStyle=KIT.olive; ctx.textAlign="center"; ctx.textBaseline="alphabetic";
		ctx.font="900 8px system-ui, sans-serif"; ctx.fillText("KICKS",0,11,28);
		ctx.font="900 21px system-ui, sans-serif"; ctx.fillText("10",0,31);
		ctx.restore();
		plainHead(b, K.hair, K.skin, true);
		ctx.restore();
	}

	// ---------- ball ----------
	const PENT = (cx: number, cy: number, r: number, rot: number): Pt[] =>
		Array.from({ length: 5 }, (_, i) => { const a = rot + i * (Math.PI * 2 / 5); return [cx + Math.cos(a) * r, cy + Math.sin(a) * r] as Pt; });
	// The ball near the camera is drawn a little smaller than true size, to match the kicker.
	function ball(kick: Kick, x: number, y: number, z: number, spin: number, alpha = 1, gold = false) {
		const cam = camera(kick);
		const [sx, sy, k] = project(cam, x, y, z);
		const [gx, gy] = project(cam, x, 0, z);
		const depth = cam.F / k;
		const r = BALL_R * k * clamp(depth / 13, KICKER_CHEAT + 0.1, 1);
		ctx.fillStyle = `rgba(20,27,45,${0.25 * alpha * clamp(1 - (y - BALL_R) / 3)})`;
		ctx.beginPath(); ctx.ellipse(gx, gy, r * 0.95, r * 0.3, 0, 0, Math.PI * 2); ctx.fill();
		const R = 17, scale = r / R;
		ctx.save();
		ctx.globalAlpha = alpha;
		ctx.translate(sx, sy - (r - BALL_R * k)); ctx.scale(scale, scale);
		const body = ctx.createRadialGradient(-5, -6, 2, 0, 0, R);
		if (gold) { body.addColorStop(0, "#fff6cc"); body.addColorStop(0.6, "#f2c94c"); body.addColorStop(1, "#b8860b"); }
		else { body.addColorStop(0, "#ffffff"); body.addColorStop(0.7, "#f1f2f3"); body.addColorStop(1, "#c9ced6"); }
		ctx.fillStyle = body; ctx.beginPath(); ctx.arc(0, 0, R, 0, Math.PI * 2); ctx.fill();
		ctx.save(); ctx.clip(); ctx.rotate(spin);
		const stepA = Math.PI * 2 / 5;
		const centre = PENT(0, 0, R * 0.31, -Math.PI / 2);
		const outer = Array.from({ length: 5 }, (_, i) => { const a = -Math.PI / 2 + i * stepA; return PENT(Math.cos(a) * R * 0.8, Math.sin(a) * R * 0.8, R * 0.27, a + Math.PI); });
		const xmas = !gold && isChristmas();
		[centre, ...outer].forEach((pent, p) => {
			ctx.fillStyle = gold ? "#7a5600" : xmas ? christmasPanel(p) : K.navy;
			ctx.beginPath(); pent.forEach((pt, i) => ctx[i ? "lineTo" : "moveTo"](...pt)); ctx.closePath(); ctx.fill();
		});
		ctx.strokeStyle = "rgba(20,27,45,0.7)"; ctx.lineWidth = 1;
		ctx.beginPath();
		for (let i = 0; i < 5; i++) {
			ctx.moveTo(...centre[i]); ctx.lineTo(...outer[i][0]);
			const m = -Math.PI / 2 + (i + 0.5) * stepA;
			const joint: Pt = [Math.cos(m) * R * 0.86, Math.sin(m) * R * 0.86];
			ctx.moveTo(...outer[i][3]); ctx.lineTo(...joint); ctx.lineTo(...outer[(i + 1) % 5][2]);
		}
		ctx.stroke();
		ctx.restore();
		const shade = ctx.createRadialGradient(-6, -7, 3, 0, 0, R);
		shade.addColorStop(0, "rgba(255,255,255,0.35)"); shade.addColorStop(0.6, "rgba(255,255,255,0)"); shade.addColorStop(1, "rgba(20,27,45,0.28)");
		ctx.fillStyle = shade; ctx.beginPath(); ctx.arc(0, 0, R, 0, Math.PI * 2); ctx.fill();
		ctx.strokeStyle = K.navy; ctx.lineWidth = 1.6 / scale; ctx.beginPath(); ctx.arc(0, 0, R, 0, Math.PI * 2); ctx.stroke();
		ctx.restore();
	}

	return { scene, keeperPose, gloves, keeper, wallMan, kicker, ball };
}
