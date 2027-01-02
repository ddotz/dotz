import argparse
import json
import math
import os
import sys
import tempfile


def emit_error(message: str, hint: str = "python3 -m pip install pillow numpy") -> int:
	sys.stderr.write(json.dumps({"ok": False, "error": message, "hint": hint}, ensure_ascii=False) + "\n")
	return 2


try:
	import numpy as np
	from PIL import Image, ImageDraw, ImageFilter, ImageFont
except Exception as import_err:
	sys.exit(emit_error(f"Pillow 또는 NumPy를 불러올 수 없어요: {import_err}"))

try:
	import mlx.core as mx
	HAS_MLX = True
except Exception:
	mx = None
	HAS_MLX = False


def parse_hex_rgb(hex_color: str, fallback=(20, 24, 36)):
	s = (hex_color or "").strip().lstrip("#")
	if len(s) == 3:
		s = "".join(c * 2 for c in s)
	if len(s) != 6:
		return fallback
	try:
		return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
	except ValueError:
		return fallback


def load_rgba_array(path: str, max_w: int, max_h: int):
	img = Image.open(path).convert("RGBA")
	w, h = img.size
	cap_w = max(64, int(max_w * 1.5))
	cap_h = max(64, int(max_h * 1.5))
	if w > cap_w or h > cap_h:
		ratio = min(cap_w / w, cap_h / h)
		img = img.resize((max(2, int(w * ratio)), max(2, int(h * ratio))), Image.Resampling.LANCZOS)
	arr = np.asarray(img, dtype=np.float32) / 255.0
	return arr, img


def load_depth_array(path: str, target_shape):
	h, w = target_shape
	img = Image.open(path).convert("L")
	if img.size != (w, h):
		img = img.resize((w, h), Image.Resampling.BILINEAR)
	return np.asarray(img, dtype=np.float32) / 255.0


def bilinear_sample_2d(grid, u, v):
	h, w = grid.shape[:2]
	x = np.clip(u, 0.0, 1.0) * (w - 1)
	y = np.clip(v, 0.0, 1.0) * (h - 1)
	x0 = np.floor(x).astype(np.int32)
	y0 = np.floor(y).astype(np.int32)
	x1 = np.minimum(x0 + 1, w - 1)
	y1 = np.minimum(y0 + 1, h - 1)
	fx = (x - x0).astype(np.float32)
	fy = (y - y0).astype(np.float32)

	if grid.ndim == 2:
		v00 = grid[y0, x0]
		v10 = grid[y0, x1]
		v01 = grid[y1, x0]
		v11 = grid[y1, x1]
		return (
			v00 * (1.0 - fx) * (1.0 - fy)
			+ v10 * fx * (1.0 - fy)
			+ v01 * (1.0 - fx) * fy
			+ v11 * fx * fy
		)

	fx3 = fx[..., None]
	fy3 = fy[..., None]
	v00 = grid[y0, x0]
	v10 = grid[y0, x1]
	v01 = grid[y1, x0]
	v11 = grid[y1, x1]
	return (
		v00 * (1.0 - fx3) * (1.0 - fy3)
		+ v10 * fx3 * (1.0 - fy3)
		+ v01 * (1.0 - fx3) * fy3
		+ v11 * fx3 * fy3
	)


def mlx_relief_trace(depth_map, base_u, base_v, shift_u: float, shift_v: float, steps: int = 8):
	dh, dw = depth_map.shape
	d_mx = mx.array(depth_map)
	bu = mx.array(base_u)
	bv = mx.array(base_v)
	hit = mx.zeros(bu.shape, dtype=mx.bool_)
	hit_u = mx.clip(bu, 0.0, 1.0)
	hit_v = mx.clip(bv, 0.0, 1.0)
	hit_d = mx.zeros(bu.shape, dtype=mx.float32)
	prev_layer = 1.0

	for step_idx in range(steps + 1):
		layer = max(0.0, 1.0 - step_idx / float(steps))
		pu = mx.clip(bu + shift_u * layer, 0.0, 1.0)
		pv = mx.clip(bv + shift_v * layer, 0.0, 1.0)
		ix = mx.clip(mx.round(pu * (dw - 1)).astype(mx.int32), 0, dw - 1)
		iy = mx.clip(mx.round(pv * (dh - 1)).astype(mx.int32), 0, dh - 1)
		sampled = d_mx[iy, ix]
		newly = mx.logical_and(mx.logical_not(hit), sampled >= layer)
		mid_layer = 0.5 * (layer + prev_layer)
		mu = mx.clip(bu + shift_u * mid_layer, 0.0, 1.0)
		mv = mx.clip(bv + shift_v * mid_layer, 0.0, 1.0)
		mix = mx.clip(mx.round(mu * (dw - 1)).astype(mx.int32), 0, dw - 1)
		miy = mx.clip(mx.round(mv * (dh - 1)).astype(mx.int32), 0, dh - 1)
		mid_d = d_mx[miy, mix]
		use_mid = mid_d >= mid_layer
		ref_u = mx.where(use_mid, mu, pu)
		ref_v = mx.where(use_mid, mv, pv)
		ref_d = mx.where(use_mid, mid_d, sampled)
		hit_u = mx.where(newly, ref_u, hit_u)
		hit_v = mx.where(newly, ref_v, hit_v)
		hit_d = mx.where(newly, ref_d, hit_d)
		hit = mx.logical_or(hit, newly)
		prev_layer = layer

	mx.eval(hit_u, hit_v, hit_d)
	return np.asarray(hit_u, dtype=np.float32), np.asarray(hit_v, dtype=np.float32), np.asarray(hit_d, dtype=np.float32)


def numpy_relief_trace(depth_map, base_u, base_v, shift_u: float, shift_v: float, steps: int = 8):
	dh, dw = depth_map.shape
	hit = np.zeros(base_u.shape, dtype=bool)
	hit_u = np.clip(base_u, 0.0, 1.0)
	hit_v = np.clip(base_v, 0.0, 1.0)
	hit_d = np.zeros(base_u.shape, dtype=np.float32)
	lo_layer = np.zeros(base_u.shape, dtype=np.float32)
	hi_layer = np.ones(base_u.shape, dtype=np.float32)
	prev_layer = 1.0

	for step_idx in range(steps + 1):
		layer = max(0.0, 1.0 - step_idx / float(steps))
		pu = np.clip(base_u + shift_u * layer, 0.0, 1.0)
		pv = np.clip(base_v + shift_v * layer, 0.0, 1.0)
		ix = np.clip(np.rint(pu * (dw - 1)).astype(np.int32), 0, dw - 1)
		iy = np.clip(np.rint(pv * (dh - 1)).astype(np.int32), 0, dh - 1)
		sampled = depth_map[iy, ix]
		newly = (~hit) & (sampled >= layer)
		if np.any(newly):
			hit_u[newly] = pu[newly]
			hit_v[newly] = pv[newly]
			hit_d[newly] = sampled[newly]
			lo_layer[newly] = layer
			hi_layer[newly] = prev_layer
			hit |= newly
		prev_layer = layer

	if np.any(hit):
		for _ in range(3):
			mid = 0.5 * (lo_layer + hi_layer)
			mu = np.clip(base_u + shift_u * mid, 0.0, 1.0)
			mv = np.clip(base_v + shift_v * mid, 0.0, 1.0)
			ix = np.clip(np.rint(mu * (dw - 1)).astype(np.int32), 0, dw - 1)
			iy = np.clip(np.rint(mv * (dh - 1)).astype(np.int32), 0, dh - 1)
			md = depth_map[iy, ix]
			deeper = hit & (md >= mid)
			shallower = hit & (~deeper)
			lo_layer[deeper] = mid[deeper]
			hi_layer[shallower] = mid[shallower]
			hit_u[deeper] = mu[deeper]
			hit_v[deeper] = mv[deeper]
			hit_d[deeper] = md[deeper]

	return hit_u, hit_v, hit_d


def render_plane_layer(
	color_arr,
	depth_arr,
	u0,
	v0,
	width: int,
	height: int,
	plane_state: dict,
	frame_state: dict,
):
	pivot_x = float(plane_state.get("pivotX", 0.5))
	pivot_y = float(plane_state.get("pivotY", 0.5))
	scale = max(0.05, float(plane_state.get("scale", 1.0)))
	tx = float(plane_state.get("tx", 0.0))
	ty = float(plane_state.get("ty", 0.0))
	rot_deg = float(plane_state.get("rotateDeg", 0.0)) + float(frame_state.get("cameraRollDeg", 0.0))
	yaw_rad = math.radians(float(frame_state.get("cameraYawDeg", 0.0)))
	pitch_rad = math.radians(float(frame_state.get("cameraPitchDeg", 0.0)))
	rot_rad = math.radians(rot_deg)

	du = u0 - pivot_x
	dv = v0 - pivot_y
	if abs(rot_rad) > 1e-5:
		cs = math.cos(rot_rad)
		sn = math.sin(rot_rad)
		ru = du * cs - dv * sn
		rv = du * sn + dv * cs
	else:
		ru = du
		rv = dv

	if abs(yaw_rad) > 1e-5 or abs(pitch_rad) > 1e-5:
		persp = np.maximum(0.45, 1.0 + ru * math.sin(yaw_rad) * 0.65 + rv * math.sin(pitch_rad) * 0.65)
		ru = ru / persp
		rv = rv / persp

	has_depth = depth_arr is not None
	depth_strength = float(plane_state.get("depthStrength", 0.06 if has_depth else 0.0))
	tx_factor = 0.5 if (has_depth and depth_strength > 0.0) else 1.0
	base_u = pivot_x + (ru - (tx * tx_factor) / max(1, width)) / scale
	base_v = pivot_y + (rv - (ty * tx_factor) / max(1, height)) / scale

	in_bounds = (base_u >= 0.0) & (base_u <= 1.0) & (base_v >= 0.0) & (base_v <= 1.0)

	if has_depth and depth_strength > 0.0:
		cam_pan_x = float(frame_state.get("cameraPanX", 0.0))
		cam_pan_y = float(frame_state.get("cameraPanY", 0.0))
		z_val = max(0.35, float(plane_state.get("z", 1.0)))
		cam_off_x = (cam_pan_x / max(1.0, width * 0.14)) + math.sin(yaw_rad) * 2.2
		cam_off_y = (cam_pan_y / max(1.0, height * 0.14)) + math.sin(pitch_rad) * 2.2
		shift_u = -cam_off_x * depth_strength / z_val
		shift_v = -cam_off_y * depth_strength / z_val
		if HAS_MLX:
			hit_u, hit_v, hit_d = mlx_relief_trace(depth_arr, base_u, base_v, shift_u, shift_v, steps=8)
		else:
			hit_u, hit_v, hit_d = numpy_relief_trace(depth_arr, base_u, base_v, shift_u, shift_v, steps=8)
		sampled = bilinear_sample_2d(color_arr, hit_u, hit_v)
	else:
		hit_d = None
		sampled = bilinear_sample_2d(color_arr, base_u, base_v)

	role = plane_state.get("role", "bg")
	if role != "bg":
		sampled[..., 3] *= in_bounds.astype(np.float32)

	bokeh_strength = float(plane_state.get("bokehStrength", 0.0))
	focus_depth = float(plane_state.get("focusDepth", frame_state.get("focusDepth", 0.65)))
	blur_px = float(plane_state.get("blurPx", 0.0))

	if hit_d is not None and bokeh_strength > 0.01:
		radius = max(1.2, min(10.0, bokeh_strength * 14.0))
		pil_sharp = Image.fromarray(np.clip(sampled * 255.0, 0, 255).astype(np.uint8), mode="RGBA")
		pil_blur = pil_sharp.filter(ImageFilter.GaussianBlur(radius=radius))
		blurred = np.asarray(pil_blur, dtype=np.float32) / 255.0
		coc = np.clip(np.abs(hit_d - focus_depth) * bokeh_strength * 2.2, 0.0, 1.0)[..., None]
		sampled = sampled * (1.0 - coc) + blurred * coc
	elif blur_px > 0.25:
		pil_sharp = Image.fromarray(np.clip(sampled * 255.0, 0, 255).astype(np.uint8), mode="RGBA")
		pil_blur = pil_sharp.filter(ImageFilter.GaussianBlur(radius=min(12.0, blur_px)))
		sampled = np.asarray(pil_blur, dtype=np.float32) / 255.0

	tint_opacity = float(plane_state.get("tintOpacity", 0.0))
	tint_color = plane_state.get("tintColor")
	if tint_color and tint_opacity > 0.005:
		tr, tg, tb = [c / 255.0 for c in parse_hex_rgb(tint_color, (255, 255, 255))]
		sampled[..., 0] = sampled[..., 0] * (1.0 - tint_opacity) + tr * tint_opacity
		sampled[..., 1] = sampled[..., 1] * (1.0 - tint_opacity) + tg * tint_opacity
		sampled[..., 2] = sampled[..., 2] * (1.0 - tint_opacity) + tb * tint_opacity

	opacity = max(0.0, min(1.0, float(plane_state.get("opacity", 1.0))))
	if opacity < 0.999:
		sampled[..., 3] *= opacity
	return sampled


def alpha_composite_over(canvas_rgba, layer_rgba):
	src_a = layer_rgba[..., 3:4]
	inv_a = 1.0 - src_a
	canvas_rgba[..., :3] = layer_rgba[..., :3] * src_a + canvas_rgba[..., :3] * inv_a
	canvas_rgba[..., 3:4] = src_a + canvas_rgba[..., 3:4] * inv_a


def composite_character_pil(canvas_img, char_img, ch_state: dict):
	cw, ch = canvas_img.size
	box_h = max(16, int(round(float(ch_state.get("boxH", ch * 0.6)))))
	aspect = char_img.width / max(1, char_img.height)
	box_w = max(16, int(round(box_h * aspect)))
	scale_x = max(0.1, float(ch_state.get("scaleX", 1.0)))
	scale_y = max(0.1, float(ch_state.get("scaleY", 1.0)))
	tw = max(8, int(round(box_w * scale_x)))
	th = max(8, int(round(box_h * scale_y)))

	resized = char_img.resize((tw, th), Image.Resampling.LANCZOS)
	grounding = ch_state.get("grounding") or {}

	amb_op = float(grounding.get("ambientTintOpacity", 0.0))
	if amb_op > 0.005:
		ar, ag, ab = parse_hex_rgb(grounding.get("ambientTint", "#FFF4E0"), (255, 244, 224))
		arr = np.asarray(resized, dtype=np.float32)
		arr[..., 0] = arr[..., 0] * (1.0 - amb_op) + ar * amb_op
		arr[..., 1] = arr[..., 1] * (1.0 - amb_op) + ag * amb_op
		arr[..., 2] = arr[..., 2] * (1.0 - amb_op) + ab * amb_op
		resized = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGBA")

	rim_op = float(grounding.get("rimLightOpacity", 0.0))
	if rim_op > 0.01:
		rr, rg, rb = parse_hex_rgb(grounding.get("rimLightColor", "#FFE6B8"), (255, 230, 184))
		ang = math.radians(float(grounding.get("rimLightAngleDeg", -35.0)))
		dx = int(round(math.cos(ang) * max(2, tw * 0.025)))
		dy = int(round(math.sin(ang) * max(2, th * 0.025)))
		alpha_ch = resized.split()[3]
		shifted = Image.new("L", (tw, th), 0)
		shifted.paste(alpha_ch, (dx, dy))
		a_np = np.asarray(alpha_ch, dtype=np.float32) / 255.0
		s_np = np.asarray(shifted, dtype=np.float32) / 255.0
		edge = np.clip(a_np - s_np, 0.0, 1.0) * rim_op
		c_np = np.asarray(resized, dtype=np.float32)
		c_np[..., 0] = np.clip(c_np[..., 0] + rr * edge, 0, 255)
		c_np[..., 1] = np.clip(c_np[..., 1] + rg * edge, 0, 255)
		c_np[..., 2] = np.clip(c_np[..., 2] + rb * edge, 0, 255)
		resized = Image.fromarray(c_np.astype(np.uint8), mode="RGBA")

	rot_deg = float(ch_state.get("rotateDeg", 0.0))
	if abs(rot_deg) > 0.05:
		resized = resized.rotate(-rot_deg, resample=Image.Resampling.BICUBIC, expand=True)

	cx = float(ch_state.get("cx", cw * 0.5))
	cy = float(ch_state.get("cy", ch * 0.6))
	pivot_x = float(ch_state.get("pivotX", 0.5))
	pivot_y = float(ch_state.get("pivotY", 0.88))

	if grounding.get("contactShadow", True):
		sh_op = int(max(0, min(255, round(float(grounding.get("shadowOpacity", 0.34)) * 255))))
		sh_off_y = float(grounding.get("shadowOffsetY", 10.0))
		sh_rx = max(12, int(round(tw * 0.42 * float(grounding.get("shadowScaleX", 0.72)))))
		sh_ry = max(6, int(round(th * 0.055)))
		foot_y = int(round(cy + (1.0 - pivot_y) * th + sh_off_y))
		shadow_layer = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
		sdraw = ImageDraw.Draw(shadow_layer)
		sdraw.ellipse([int(cx - sh_rx), foot_y - sh_ry, int(cx + sh_rx), foot_y + sh_ry], fill=(10, 12, 18, sh_op))
		shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=max(3, sh_ry * 0.55)))
		canvas_img.alpha_composite(shadow_layer)

	paste_x = int(round(cx - resized.width * pivot_x))
	paste_y = int(round(cy - resized.height * pivot_y))
	canvas_img.alpha_composite(resized, dest=(paste_x, paste_y))


def load_subtitle_font(font_files, font_size: int):
	candidates = list(font_files or []) + [
		"/System/Library/Fonts/Supplemental/AppleGothic.ttf",
		"/System/Library/Fonts/AppleSDGothicNeo.ttc",
	]
	for fp in candidates:
		if fp and os.path.exists(fp):
			try:
				return ImageFont.truetype(fp, font_size)
			except Exception:
				continue
	return ImageFont.load_default()


def draw_atmosphere_and_subtitle(canvas_img, frame_state: dict, spec_atmo: dict, spec_sub: dict, sub_font, vig_mask):
	cw, ch = canvas_img.size
	particles = frame_state.get("particles") or []
	if particles:
		p_conf = spec_atmo.get("particles") or {}
		pr, pg, pb = parse_hex_rgb(p_conf.get("color", "#FFF6DC"), (255, 246, 220))
		overlay = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
		draw = ImageDraw.Draw(overlay)
		for pt in particles:
			px = float(pt["x"])
			py = float(pt["y"])
			r = max(1.0, float(pt["r"]))
			op = int(max(0, min(255, round(float(pt["opacity"]) * 255))))
			draw.ellipse([px - r, py - r, px + r, py + r], fill=(pr, pg, pb, op))
		canvas_img.alpha_composite(overlay)

	vig = float(spec_atmo.get("vignette", 0.0))
	grain = float(spec_atmo.get("grain", 0.0))
	if vig > 0.005 or grain > 0.005:
		arr = np.asarray(canvas_img, dtype=np.float32)
		if vig > 0.005:
			arr[..., :3] *= (1.0 - vig_mask * vig * 0.68)[..., None]
		if grain > 0.005:
			rng = np.random.default_rng(int(frame_state.get("frame", 0)) * 7919 + 17)
			noise = (rng.random((ch, cw, 1), dtype=np.float32) - 0.5) * (grain * 36.0)
			arr[..., :3] = np.clip(arr[..., :3] + noise, 0.0, 255.0)
		canvas_img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGBA")

	sub = frame_state.get("subtitle")
	if sub and spec_sub.get("enabled", True) is not False:
		text = str(sub.get("text", "")).strip()
		if text:
			scrim_op = float(spec_sub.get("scrimBottom", 0.42))
			scrim_h = int(round(ch * 0.24))
			if scrim_op > 0.01 and scrim_h > 4:
				grad = np.linspace(0.0, scrim_op * 255.0, scrim_h, dtype=np.float32)[:, None]
				scrim_arr = np.zeros((scrim_h, cw, 4), dtype=np.uint8)
				scrim_arr[..., 3] = np.broadcast_to(grad, (scrim_h, cw)).astype(np.uint8)
				scrim_img = Image.fromarray(scrim_arr, mode="RGBA")
				canvas_img.alpha_composite(scrim_img, dest=(0, ch - scrim_h))

			draw = ImageDraw.Draw(canvas_img)
			bbox = draw.textbbox((0, 0), text, font=sub_font)
			tw = bbox[2] - bbox[0]
			th = bbox[3] - bbox[1]
			tx = int(round((cw - tw) * 0.5))
			ty = int(round(ch * 0.86 - th * 0.5))
			draw.text((tx + 2, ty + 2), text, font=sub_font, fill=(0, 0, 0, 200))
			draw.text((tx, ty), text, font=sub_font, fill=(255, 255, 255, 250))

	return canvas_img


def save_png_atomic(img, out_path: str):
	out_dir = os.path.dirname(os.path.abspath(out_path))
	os.makedirs(out_dir, exist_ok=True)
	fd, tmp_path = tempfile.mkstemp(prefix=".pilot-", suffix=".png", dir=out_dir)
	os.close(fd)
	try:
		img.save(tmp_path, format="PNG")
		os.replace(tmp_path, out_path)
	except Exception:
		if os.path.exists(tmp_path):
			os.remove(tmp_path)
		raise


def main() -> int:
	parser = argparse.ArgumentParser()
	parser.add_argument("--spec-json", required=True)
	parser.add_argument("--pilot-dir", default="")
	parser.add_argument("--probe", action="store_true")
	args = parser.parse_args()

	if args.probe:
		sys.stdout.write(json.dumps({"ok": True, "mlx": HAS_MLX, "numpy": True, "pillow": True}) + "\n")
		return 0

	with open(args.spec_json, "r", encoding="utf-8") as fh:
		job = json.load(fh)

	width = int(job["width"])
	height = int(job["height"])
	atmo = job.get("atmosphere") or {}
	sub_cfg = job.get("subtitles") or {}
	bg_rgb = parse_hex_rgb(atmo.get("backgroundColor", "#141824"), (20, 24, 36))
	bg_norm = np.array([bg_rgb[0] / 255.0, bg_rgb[1] / 255.0, bg_rgb[2] / 255.0, 1.0], dtype=np.float32)

	u_lin = np.linspace(0.0, 1.0, width, dtype=np.float32)
	v_lin = np.linspace(0.0, 1.0, height, dtype=np.float32)
	u0, v0 = np.meshgrid(u_lin, v_lin)

	dist_vig = np.sqrt(((u0 - 0.5) * 1.18) ** 2 + (v0 - 0.5) ** 2)
	vig_mask = np.clip((dist_vig - 0.36) / 0.56, 0.0, 1.0)
	vig_mask = vig_mask * vig_mask * (3.0 - 2.0 * vig_mask)

	plane_color_cache = {}
	plane_depth_cache = {}
	char_img_cache = {}

	for p_asset in job.get("planeAssets") or []:
		p_path = p_asset["absPath"]
		if p_path not in plane_color_cache:
			arr, _ = load_rgba_array(p_path, width, height)
			plane_color_cache[p_path] = arr
		d_path = p_asset.get("absDepthMap")
		if d_path and (p_path, d_path) not in plane_depth_cache:
			sh, sw = plane_color_cache[p_path].shape[:2]
			plane_depth_cache[(p_path, d_path)] = load_depth_array(d_path, (sh, sw))

	for c_path in job.get("characterAssets") or []:
		if c_path not in char_img_cache:
			char_img_cache[c_path] = Image.open(c_path).convert("RGBA")

	font_size = max(16, int(round(height * 0.048)))
	sub_font = load_subtitle_font(sub_cfg.get("fontFiles"), font_size)
	pilot_targets = job.get("pilotTargets") or []
	frames = job.get("frames") or []

	canvas_rgba = np.empty((height, width, 4), dtype=np.float32)
	written_pilots = []

	for idx, frame_state in enumerate(frames):
		canvas_rgba[:] = bg_norm
		items = []
		for pl in frame_state.get("planes") or []:
			items.append((float(pl.get("z", 1.0)), 0, pl))
		for ch in frame_state.get("characters") or []:
			items.append((float(ch.get("z", 1.0)), 1, ch))
		items.sort(key=lambda item: (-item[0], item[1]))

		pil_stage = None
		for _, kind, obj in items:
			if kind == 0:
				if pil_stage is not None:
					canvas_rgba[:] = np.asarray(pil_stage, dtype=np.float32) / 255.0
					pil_stage = None
				p_abs = obj["absPath"]
				d_abs = obj.get("absDepthMap")
				color_arr = plane_color_cache[p_abs]
				depth_arr = plane_depth_cache.get((p_abs, d_abs)) if d_abs else None
				layer = render_plane_layer(color_arr, depth_arr, u0, v0, width, height, obj, frame_state)
				alpha_composite_over(canvas_rgba, layer)
			else:
				if pil_stage is None:
					pil_stage = Image.fromarray(np.clip(canvas_rgba * 255.0, 0, 255).astype(np.uint8), mode="RGBA")
				char_img = char_img_cache[obj["absVariantPath"]]
				composite_character_pil(pil_stage, char_img, obj)

		if pil_stage is None:
			pil_stage = Image.fromarray(np.clip(canvas_rgba * 255.0, 0, 255).astype(np.uint8), mode="RGBA")

		final_img = draw_atmosphere_and_subtitle(pil_stage, frame_state, atmo, sub_cfg, sub_font, vig_mask)

		if args.pilot_dir:
			target_path = pilot_targets[idx]["outPath"]
			save_png_atomic(final_img, target_path)
			written_pilots.append(target_path)
		else:
			sys.stdout.buffer.write(final_img.tobytes("raw", "RGBA"))
			if idx % 10 == 9:
				sys.stdout.buffer.flush()

	if args.pilot_dir:
		sys.stdout.write(
			json.dumps({"ok": True, "mlx": HAS_MLX, "pilotFrames": written_pilots}, ensure_ascii=False) + "\n"
		)
	else:
		sys.stdout.buffer.flush()
	return 0


if __name__ == "__main__":
	sys.exit(main())
