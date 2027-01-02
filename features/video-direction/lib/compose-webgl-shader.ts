import { resolveCanvasSize, type Compose25dSpec } from "./compose25d-spec.ts";

export const DEPTH_PARALLAX_VERTEX_GLSL = `#version 300 es
precision highp float;

const vec2 POSITIONS[4] = vec2[4](
	vec2(-1.0, -1.0),
	vec2( 1.0, -1.0),
	vec2(-1.0,  1.0),
	vec2( 1.0,  1.0)
);

out vec2 vUv;

void main() {
	vec2 pos = POSITIONS[gl_VertexID];
	vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
	gl_Position = vec4(pos, 0.0, 1.0);
}
`;

export const DEPTH_PARALLAX_FRAGMENT_GLSL = `#version 300 es
precision highp float;

uniform sampler2D uColorMap;
uniform sampler2D uDepthMap;
uniform vec2 uResolution;
uniform vec2 uCameraOffset;
uniform float uZoom;
uniform vec2 uTilt;
uniform float uRoll;
uniform float uDepthStrength;
uniform float uFocusDepth;
uniform float uBokehStrength;
uniform float uVignette;
uniform float uGrain;
uniform float uTime;

in vec2 vUv;
out vec4 fragColor;

const int RELIEF_STEPS = 10;
const int REFINE_STEPS = 3;

float hash12(vec2 p) {
	vec3 p3 = fract(vec3(p.xyx) * 0.1031);
	p3 += dot(p3, p3.yzx + 33.33);
	return fract((p3.x + p3.y) * p3.z);
}

vec2 applyCameraTransform(vec2 uv) {
	vec2 centered = uv - 0.5;
	float cs = cos(uRoll);
	float sn = sin(uRoll);
	vec2 rotated = vec2(centered.x * cs - centered.y * sn, centered.x * sn + centered.y * cs);
	float persp = max(0.45, 1.0 + rotated.x * uTilt.x * 0.65 + rotated.y * uTilt.y * 0.65);
	vec2 tilted = rotated / persp;
	return tilted / max(0.25, uZoom) + 0.5;
}

vec3 reliefParallaxTrace(vec2 baseUv, vec2 shiftVec) {
	float stepSize = 1.0 / float(RELIEF_STEPS);
	float currLayer = 1.0;
	float prevLayer = 1.0;
	vec2 hitUv = clamp(baseUv, 0.001, 0.999);
	float hitDepth = texture(uDepthMap, hitUv).r;
	bool found = false;

	for (int i = 0; i <= RELIEF_STEPS; i++) {
		vec2 probeUv = clamp(baseUv + shiftVec * currLayer, 0.001, 0.999);
		float sampledDepth = texture(uDepthMap, probeUv).r;
		if (sampledDepth >= currLayer) {
			float lo = currLayer;
			float hi = prevLayer;
			for (int j = 0; j < REFINE_STEPS; j++) {
				float mid = 0.5 * (lo + hi);
				vec2 midUv = clamp(baseUv + shiftVec * mid, 0.001, 0.999);
				float midDepth = texture(uDepthMap, midUv).r;
				if (midDepth >= mid) {
					lo = mid;
					hitUv = midUv;
					hitDepth = midDepth;
				} else {
					hi = mid;
				}
			}
			found = true;
			break;
		}
		prevLayer = currLayer;
		currLayer = max(0.0, currLayer - stepSize);
	}

	if (!found) {
		hitUv = clamp(baseUv, 0.001, 0.999);
		hitDepth = texture(uDepthMap, hitUv).r;
	}
	return vec3(hitUv, hitDepth);
}

vec4 sampleDepthBokeh(vec2 uv, float centerDepth) {
	float coc = abs(centerDepth - uFocusDepth) * uBokehStrength;
	vec4 baseSample = texture(uColorMap, uv);
	if (coc <= 0.0015) {
		return baseSample;
	}
	vec2 texel = (coc * 14.0) / max(uResolution, vec2(1.0));
	const vec2 DISK[8] = vec2[8](
		vec2( 1.000,  0.000),
		vec2( 0.707,  0.707),
		vec2( 0.000,  1.000),
		vec2(-0.707,  0.707),
		vec2(-1.000,  0.000),
		vec2(-0.707, -0.707),
		vec2( 0.000, -1.000),
		vec2( 0.707, -0.707)
	);
	vec4 accum = baseSample * 1.5;
	float weightSum = 1.5;
	for (int i = 0; i < 8; i++) {
		vec2 tapUv = clamp(uv + DISK[i] * texel, 0.001, 0.999);
		float tapDepth = texture(uDepthMap, tapUv).r;
		float tapCoc = abs(tapDepth - uFocusDepth) * uBokehStrength;
		float depthGate = smoothstep(0.28, 0.0, max(0.0, tapDepth - centerDepth));
		float w = mix(0.25, 1.0, clamp(tapCoc * 2.5, 0.0, 1.0)) * mix(0.35, 1.0, depthGate);
		accum += texture(uColorMap, tapUv) * w;
		weightSum += w;
	}
	return accum / max(weightSum, 0.001);
}

void main() {
	vec2 baseUv = applyCameraTransform(vUv);
	vec2 shiftVec = -(uCameraOffset + uTilt * 0.55) * uDepthStrength;
	vec3 traced = reliefParallaxTrace(baseUv, shiftVec);
	vec4 col = sampleDepthBokeh(traced.xy, traced.z);

	if (uVignette > 0.001) {
		float dist = length((vUv - 0.5) * vec2(1.18, 1.0));
		float vig = smoothstep(0.36, 0.92, dist);
		col.rgb *= (1.0 - vig * uVignette * 0.72);
	}

	if (uGrain > 0.001) {
		float n = hash12(gl_FragCoord.xy + fract(uTime * 17.31) * 197.0) - 0.5;
		col.rgb = clamp(col.rgb + n * uGrain * 0.14, 0.0, 1.0);
	}

	fragColor = col;
}
`;

export function buildRemotionDepthShaderModule(): string {
	return [
		`export const DEPTH_PARALLAX_VERTEX_GLSL = ${JSON.stringify(DEPTH_PARALLAX_VERTEX_GLSL)};`,
		"",
		`export const DEPTH_PARALLAX_FRAGMENT_GLSL = ${JSON.stringify(DEPTH_PARALLAX_FRAGMENT_GLSL)};`,
		"",
		"export function compileDepthParallaxProgram(gl: WebGL2RenderingContext): WebGLProgram {",
		"\tconst compile = (type: number, source: string): WebGLShader => {",
		"\t\tconst shader = gl.createShader(type);",
		"\t\tif (!shader) throw new Error(\"WebGL2 shader allocation failed\");",
		"\t\tgl.shaderSource(shader, source);",
		"\t\tgl.compileShader(shader);",
		"\t\tif (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {",
		"\t\t\tconst info = gl.getShaderInfoLog(shader) ?? \"unknown shader error\";",
		"\t\t\tgl.deleteShader(shader);",
		"\t\t\tthrow new Error(info);",
		"\t\t}",
		"\t\treturn shader;",
		"\t};",
		"\tconst vs = compile(gl.VERTEX_SHADER, DEPTH_PARALLAX_VERTEX_GLSL);",
		"\tconst fs = compile(gl.FRAGMENT_SHADER, DEPTH_PARALLAX_FRAGMENT_GLSL);",
		"\tconst program = gl.createProgram();",
		"\tif (!program) throw new Error(\"WebGL2 program allocation failed\");",
		"\tgl.attachShader(program, vs);",
		"\tgl.attachShader(program, fs);",
		"\tgl.linkProgram(program);",
		"\tgl.deleteShader(vs);",
		"\tgl.deleteShader(fs);",
		"\tif (!gl.getProgramParameter(program, gl.LINK_STATUS)) {",
		"\t\tconst info = gl.getProgramInfoLog(program) ?? \"unknown link error\";",
		"\t\tgl.deleteProgram(program);",
		"\t\tthrow new Error(info);",
		"\t}",
		"\treturn program;",
		"}",
		"",
	].join("\n");
}

export function buildRemotionDepthParallaxComponent(): string {
	return [
		'import React, { useEffect, useRef } from "react";',
		'import { compileDepthParallaxProgram } from "./depth-shader";',
		"",
		"export type DepthParallaxPlaneProps = {",
		"\tcolorSrc: string;",
		"\tdepthSrc?: string;",
		"\twidth: number;",
		"\theight: number;",
		"\tcameraOffset: [number, number];",
		"\tzoom: number;",
		"\ttilt: [number, number];",
		"\trollRad?: number;",
		"\tdepthStrength?: number;",
		"\tfocusDepth?: number;",
		"\tbokehStrength?: number;",
		"\tvignette?: number;",
		"\tgrain?: number;",
		"\ttimeSec?: number;",
		"\topacity?: number;",
		"};",
		"",
		"function uploadImageTexture(gl: WebGL2RenderingContext, unit: number, src: HTMLImageElement | Uint8Array, w = 2, h = 2): WebGLTexture | null {",
		"\tconst tex = gl.createTexture();",
		"\tif (!tex) return null;",
		"\tgl.activeTexture(gl.TEXTURE0 + unit);",
		"\tgl.bindTexture(gl.TEXTURE_2D, tex);",
		"\tgl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);",
		"\tgl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);",
		"\tgl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);",
		"\tgl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);",
		"\tif (src instanceof Uint8Array) {",
		"\t\tgl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);",
		"\t} else {",
		"\t\tgl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);",
		"\t}",
		"\treturn tex;",
		"}",
		"",
		"function makeFallbackDepthPixels(): Uint8Array {",
		"\tconst h = 64;",
		"\tconst buf = new Uint8Array(4 * h * 4);",
		"\tfor (let y = 0; y < h; y++) {",
		"\t\tconst g = Math.round((y / (h - 1)) * 255);",
		"\t\tfor (let x = 0; x < 4; x++) {",
		"\t\t\tconst o = (y * 4 + x) * 4;",
		"\t\t\tbuf[o] = g; buf[o + 1] = g; buf[o + 2] = g; buf[o + 3] = 255;",
		"\t\t}",
		"\t}",
		"\treturn buf;",
		"}",
		"",
		"export const DepthParallaxPlane: React.FC<DepthParallaxPlaneProps> = props => {",
		"\tconst canvasRef = useRef<HTMLCanvasElement | null>(null);",
		"\tconst stateRef = useRef<{ gl: WebGL2RenderingContext; program: WebGLProgram; vao: WebGLVertexArrayObject | null; colorTex: WebGLTexture | null; depthTex: WebGLTexture | null } | null>(null);",
		"",
		"\tuseEffect(() => {",
		"\t\tconst canvas = canvasRef.current;",
		"\t\tif (!canvas) return;",
		"\t\tconst gl = canvas.getContext(\"webgl2\", { alpha: true, premultipliedAlpha: false, antialias: true });",
		"\t\tif (!gl) return;",
		"\t\tconst program = compileDepthParallaxProgram(gl);",
		"\t\tconst vao = gl.createVertexArray();",
		"\t\tconst fallbackDepth = uploadImageTexture(gl, 1, makeFallbackDepthPixels(), 4, 64);",
		"\t\tstateRef.current = { gl, program, vao, colorTex: null, depthTex: fallbackDepth };",
		"",
		"\t\tlet alive = true;",
		"\t\tconst loadImg = (src: string, unit: number, key: \"colorTex\" | \"depthTex\") => {",
		"\t\t\tconst img = new Image();",
		"\t\t\timg.crossOrigin = \"anonymous\";",
		"\t\t\timg.onload = () => {",
		"\t\t\t\tif (!alive || !stateRef.current) return;",
		"\t\t\t\tconst prev = stateRef.current[key];",
		"\t\t\t\tstateRef.current[key] = uploadImageTexture(gl, unit, img);",
		"\t\t\t\tif (prev) gl.deleteTexture(prev);",
		"\t\t\t};",
		"\t\t\timg.src = src;",
		"\t\t};",
		"\t\tloadImg(props.colorSrc, 0, \"colorTex\");",
		"\t\tif (props.depthSrc) loadImg(props.depthSrc, 1, \"depthTex\");",
		"",
		"\t\treturn () => {",
		"\t\t\talive = false;",
		"\t\t\tif (stateRef.current?.colorTex) gl.deleteTexture(stateRef.current.colorTex);",
		"\t\t\tif (stateRef.current?.depthTex) gl.deleteTexture(stateRef.current.depthTex);",
		"\t\t\tif (vao) gl.deleteVertexArray(vao);",
		"\t\t\tgl.deleteProgram(program);",
		"\t\t\tstateRef.current = null;",
		"\t\t};",
		"\t}, [props.colorSrc, props.depthSrc]);",
		"",
		"\tuseEffect(() => {",
		"\t\tconst st = stateRef.current;",
		"\t\tif (!st || !st.colorTex || !st.depthTex) return;",
		"\t\tconst { gl, program, vao } = st;",
		"\t\tgl.viewport(0, 0, props.width, props.height);",
		"\t\tgl.clearColor(0, 0, 0, 0);",
		"\t\tgl.clear(gl.COLOR_BUFFER_BIT);",
		"\t\tgl.useProgram(program);",
		"\t\tgl.bindVertexArray(vao);",
		"\t\tgl.activeTexture(gl.TEXTURE0);",
		"\t\tgl.bindTexture(gl.TEXTURE_2D, st.colorTex);",
		"\t\tgl.activeTexture(gl.TEXTURE1);",
		"\t\tgl.bindTexture(gl.TEXTURE_2D, st.depthTex);",
		"\t\tgl.uniform1i(gl.getUniformLocation(program, \"uColorMap\"), 0);",
		"\t\tgl.uniform1i(gl.getUniformLocation(program, \"uDepthMap\"), 1);",
		"\t\tgl.uniform2f(gl.getUniformLocation(program, \"uResolution\"), props.width, props.height);",
		"\t\tgl.uniform2f(gl.getUniformLocation(program, \"uCameraOffset\"), props.cameraOffset[0], props.cameraOffset[1]);",
		"\t\tgl.uniform1f(gl.getUniformLocation(program, \"uZoom\"), props.zoom);",
		"\t\tgl.uniform2f(gl.getUniformLocation(program, \"uTilt\"), props.tilt[0], props.tilt[1]);",
		"\t\tgl.uniform1f(gl.getUniformLocation(program, \"uRoll\"), props.rollRad ?? 0);",
		"\t\tgl.uniform1f(gl.getUniformLocation(program, \"uDepthStrength\"), props.depthStrength ?? 0.06);",
		"\t\tgl.uniform1f(gl.getUniformLocation(program, \"uFocusDepth\"), props.focusDepth ?? 0.65);",
		"\t\tgl.uniform1f(gl.getUniformLocation(program, \"uBokehStrength\"), props.bokehStrength ?? 0.2);",
		"\t\tgl.uniform1f(gl.getUniformLocation(program, \"uVignette\"), props.vignette ?? 0.25);",
		"\t\tgl.uniform1f(gl.getUniformLocation(program, \"uGrain\"), props.grain ?? 0.08);",
		"\t\tgl.uniform1f(gl.getUniformLocation(program, \"uTime\"), props.timeSec ?? 0);",
		"\t\tgl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);",
		"\t});",
		"",
		"\treturn (",
		"\t\t<canvas",
		"\t\t\tref={canvasRef}",
		"\t\t\twidth={props.width}",
		"\t\t\theight={props.height}",
		'\t\t\tstyle={{ width: "100%", height: "100%", display: "block", opacity: props.opacity ?? 1 }}',
		"\t\t/>",
		"\t);",
		"};",
		"",
	].join("\n");
}

function escapeHtmlText(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildWebglPreviewHtml(spec: Compose25dSpec, opts: { title?: string } = {}): string {
	const { width, height } = resolveCanvasSize(spec);
	const title = escapeHtmlText(opts.title ?? spec.title ?? "2.5D WebGL2 Depth Parallax Preview");
	const primaryPlane = spec.planes.find(p => p.depthMap) ?? spec.planes[0];
	const payloadJson = JSON.stringify({
		width,
		height,
		fps: spec.fps,
		durationSec: spec.durationSec,
		colorSrc: primaryPlane?.path ?? "",
		depthSrc: primaryPlane?.depthMap ?? "",
		depthStrength: primaryPlane?.depthStrength ?? 0.06,
		focusDepth: primaryPlane?.focusDepth ?? 0.65,
		bokehStrength: primaryPlane?.bokehStrength ?? 0.22,
		vignette: spec.atmosphere?.vignette ?? 0.25,
		grain: spec.atmosphere?.grain ?? 0.1,
		camera: spec.camera ?? {},
	}).replace(/<\//g, "<\\/");

	return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
body { margin: 0; background: #0e1118; color: #eef2f8; font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: grid; place-items: center; min-height: 100vh; }
.wrap { width: min(92vw, 1120px); display: grid; gap: 12px; }
canvas { width: 100%; aspect-ratio: ${width} / ${height}; background: #141824; border-radius: 10px; box-shadow: 0 12px 36px rgba(0,0,0,.45); }
.bar { display: flex; gap: 12px; align-items: center; font-size: 13px; flex-wrap: wrap; }
button { background: #263147; color: #fff; border: 0; border-radius: 6px; padding: 6px 12px; cursor: pointer; }
input[type="range"] { flex: 1; min-width: 140px; }
</style>
</head>
<body>
<div class="wrap">
  <canvas id="glCanvas" width="${width}" height="${height}"></canvas>
  <div class="bar">
    <button id="toggleBtn" type="button">Pause</button>
    <label>Timeline <input id="scrub" type="range" min="0" max="1" step="0.002" value="0" /></label>
    <label>Depth <input id="depthSlider" type="range" min="0" max="0.2" step="0.005" value="${primaryPlane?.depthStrength ?? 0.06}" /></label>
    <span id="status">WebGL2 Depth Parallax</span>
  </div>
</div>
<script>
const CONFIG = ${payloadJson};
const VS_SRC = ${JSON.stringify(DEPTH_PARALLAX_VERTEX_GLSL)};
const FS_SRC = ${JSON.stringify(DEPTH_PARALLAX_FRAGMENT_GLSL)};
const canvas = document.getElementById("glCanvas");
const gl = canvas.getContext("webgl2");
const statusEl = document.getElementById("status");
const scrub = document.getElementById("scrub");
const depthSlider = document.getElementById("depthSlider");
const toggleBtn = document.getElementById("toggleBtn");
let playing = true, progress = 0, pointerX = 0, pointerY = 0;

if (!gl) {
  statusEl.textContent = "WebGL2 unavailable in this viewer";
} else {
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS_SRC));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS_SRC));
  gl.linkProgram(prog);
  const vao = gl.createVertexArray();

  const makeTex = (unit, data, w, h) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (data instanceof Uint8Array) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, data);
    return t;
  };

  const grad = new Uint8Array(4 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    const g = Math.round((y / 63) * 255);
    for (let x = 0; x < 4; x++) {
      const o = (y * 4 + x) * 4;
      grad[o] = g; grad[o + 1] = g; grad[o + 2] = g; grad[o + 3] = 255;
    }
  }
  let colorTex = makeTex(0, grad, 4, 64);
  let depthTex = makeTex(1, grad, 4, 64);

  const loadTex = (src, unit, setter) => {
    if (!src) return;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => setter(makeTex(unit, img));
    img.src = src;
  };
  loadTex(CONFIG.colorSrc, 0, t => { colorTex = t; });
  loadTex(CONFIG.depthSrc, 1, t => { depthTex = t; });

  canvas.addEventListener("pointermove", e => {
    const r = canvas.getBoundingClientRect();
    pointerX = ((e.clientX - r.left) / r.width - 0.5) * 2;
    pointerY = ((e.clientY - r.top) / r.height - 0.5) * 2;
  });
  toggleBtn.addEventListener("click", () => { playing = !playing; toggleBtn.textContent = playing ? "Pause" : "Play"; });
  scrub.addEventListener("input", () => { progress = Number(scrub.value); });

  let lastTs = performance.now();
  const render = ts => {
    const dt = (ts - lastTs) / 1000;
    lastTs = ts;
    if (playing) {
      progress = (progress + dt / Math.max(0.5, CONFIG.durationSec)) % 1;
      scrub.value = progress.toFixed(3);
    }
    const camX = Math.sin(progress * Math.PI * 2) * 0.45 + pointerX * 0.35;
    const camY = Math.cos(progress * Math.PI * 2) * 0.16 + pointerY * 0.2;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(prog);
    gl.bindVertexArray(vao);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, colorTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, depthTex);
    gl.uniform1i(gl.getUniformLocation(prog, "uColorMap"), 0);
    gl.uniform1i(gl.getUniformLocation(prog, "uDepthMap"), 1);
    gl.uniform2f(gl.getUniformLocation(prog, "uResolution"), canvas.width, canvas.height);
    gl.uniform2f(gl.getUniformLocation(prog, "uCameraOffset"), camX, camY);
    gl.uniform1f(gl.getUniformLocation(prog, "uZoom"), 1.04 + 0.04 * Math.sin(progress * Math.PI));
    gl.uniform2f(gl.getUniformLocation(prog, "uTilt"), camX * 0.14, camY * 0.1);
    gl.uniform1f(gl.getUniformLocation(prog, "uRoll"), Math.sin(progress * Math.PI * 2) * 0.015);
    gl.uniform1f(gl.getUniformLocation(prog, "uDepthStrength"), Number(depthSlider.value));
    gl.uniform1f(gl.getUniformLocation(prog, "uFocusDepth"), CONFIG.focusDepth);
    gl.uniform1f(gl.getUniformLocation(prog, "uBokehStrength"), CONFIG.bokehStrength);
    gl.uniform1f(gl.getUniformLocation(prog, "uVignette"), CONFIG.vignette);
    gl.uniform1f(gl.getUniformLocation(prog, "uGrain"), CONFIG.grain);
    gl.uniform1f(gl.getUniformLocation(prog, "uTime"), progress * CONFIG.durationSec);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    requestAnimationFrame(render);
  };
  requestAnimationFrame(render);
}
</script>
</body>
</html>
`;
}
