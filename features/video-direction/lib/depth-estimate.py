import argparse
import json
import os
import sys
import tempfile


def emit_error(message: str, hint: str = "video.ts engines setup depth") -> int:
	sys.stderr.write(json.dumps({"ok": False, "error": message, "hint": hint}, ensure_ascii=False) + "\n")
	return 2


def save_gray_png_atomic(gray_uint8, output_path: str, cache_sig: str) -> None:
	from PIL import Image
	from PIL.PngImagePlugin import PngInfo

	out_dir = os.path.dirname(os.path.abspath(output_path))
	os.makedirs(out_dir, exist_ok=True)
	img = Image.fromarray(gray_uint8, mode="L")
	info = PngInfo()
	if cache_sig:
		info.add_text("dotz_depth_cache", cache_sig)
	fd, tmp_path = tempfile.mkstemp(prefix=".depth-", suffix=".png", dir=out_dir)
	os.close(fd)
	try:
		img.save(tmp_path, format="PNG", pnginfo=info)
		os.replace(tmp_path, output_path)
	except Exception:
		if os.path.exists(tmp_path):
			os.remove(tmp_path)
		raise


def normalize_depth(arr):
	import numpy as np

	data = np.asarray(arr, dtype=np.float32)
	finite = np.isfinite(data)
	if not np.any(finite):
		return np.full(data.shape, 128, dtype=np.uint8)
	lo = float(np.percentile(data[finite], 1.0))
	hi = float(np.percentile(data[finite], 99.0))
	if hi - lo < 1e-6:
		lo = float(np.min(data[finite]))
		hi = float(np.max(data[finite]))
	if hi - lo < 1e-6:
		return np.full(data.shape, 128, dtype=np.uint8)
	norm = np.clip((data - lo) / (hi - lo), 0.0, 1.0)
	return np.round(norm * 255.0).astype(np.uint8)


def infer_transformers(input_path: str, model_id: str, device_pref: str, local_only: bool):
	import numpy as np
	import torch
	from PIL import Image
	from transformers import AutoImageProcessor, AutoModelForDepthEstimation

	if device_pref == "mps" or (device_pref == "auto" and torch.backends.mps.is_available()):
		device = torch.device("mps")
	else:
		device = torch.device("cpu")

	processor = AutoImageProcessor.from_pretrained(model_id, local_files_only=local_only)
	model = AutoModelForDepthEstimation.from_pretrained(model_id, local_files_only=local_only)
	model.to(device)
	model.eval()

	image = Image.open(input_path).convert("RGB")
	orig_w, orig_h = image.size
	inputs = processor(images=image, return_tensors="pt")
	inputs = {k: v.to(device) for k, v in inputs.items()}
	with torch.no_grad():
		outputs = model(**inputs)
		predicted = outputs.predicted_depth
		resized = torch.nn.functional.interpolate(
			predicted.unsqueeze(1),
			size=(orig_h, orig_w),
			mode="bicubic",
			align_corners=False,
		).squeeze()
		depth_np = resized.detach().to("cpu").numpy()
	return normalize_depth(depth_np), orig_w, orig_h, str(device)


def infer_onnx(input_path: str, onnx_path: str):
	import numpy as np
	import onnxruntime as ort
	from PIL import Image

	image = Image.open(input_path).convert("RGB")
	orig_w, orig_h = image.size
	resized = image.resize((518, 518), Image.Resampling.BICUBIC)
	arr = np.asarray(resized, dtype=np.float32) / 255.0
	mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
	std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
	tensor = np.transpose((arr - mean) / std, (2, 0, 1))[None, ...]

	providers = ["CoreMLExecutionProvider", "CPUExecutionProvider"]
	avail = set(ort.get_available_providers())
	chosen = [p for p in providers if p in avail] or ["CPUExecutionProvider"]
	session = ort.InferenceSession(onnx_path, providers=chosen)
	inp_name = session.get_inputs()[0].name
	raw = session.run(None, {inp_name: tensor})[0]
	depth_small = np.squeeze(raw).astype(np.float32)
	depth_img = Image.fromarray(normalize_depth(depth_small), mode="L").resize(
		(orig_w, orig_h), Image.Resampling.BICUBIC
	)
	return np.asarray(depth_img, dtype=np.uint8), orig_w, orig_h, chosen[0]


def main() -> int:
	parser = argparse.ArgumentParser()
	parser.add_argument("--input", required=True)
	parser.add_argument("--output", required=True)
	parser.add_argument("--model", default="depth-anything/Depth-Anything-V2-Small-hf")
	parser.add_argument("--device", default="auto", choices=["auto", "mps", "cpu"])
	parser.add_argument("--cache-sig", default="")
	parser.add_argument("--allow-download", action="store_true")
	parser.add_argument("--probe", action="store_true")
	args = parser.parse_args()

	if args.probe:
		backends = []
		mps = False
		try:
			import PIL
			import numpy
		except Exception as exc:
			return emit_error(f"Pillow/NumPy 누락: {exc}")
		try:
			import torch
			import transformers
			backends.append("transformers")
			mps = bool(torch.backends.mps.is_available())
		except Exception:
			pass
		try:
			import onnxruntime
			backends.append("onnxruntime")
		except Exception:
			pass
		if not backends:
			return emit_error("transformers+torch 또는 onnxruntime가 설치되어 있지 않아요")
		sys.stdout.write(json.dumps({"ok": True, "backends": backends, "mps": mps}) + "\n")
		return 0

	if not os.path.exists(args.input):
		return emit_error(f"입력 이미지를 찾을 수 없어요: {args.input}", "유효한 PNG/JPG 경로를 전달하세요")

	try:
		if args.model.lower().endswith(".onnx") and os.path.exists(args.model):
			gray, w, h, backend = infer_onnx(args.input, args.model)
		else:
			gray, w, h, backend = infer_transformers(
				args.input,
				args.model,
				args.device,
				local_only=not args.allow_download,
			)
		save_gray_png_atomic(gray, args.output, args.cache_sig)
		sys.stdout.write(
			json.dumps(
				{
					"ok": True,
					"outputPath": os.path.abspath(args.output),
					"width": w,
					"height": h,
					"backend": backend,
					"model": args.model,
				},
				ensure_ascii=False,
			)
			+ "\n"
		)
		return 0
	except ModuleNotFoundError as exc:
		return emit_error(f"깊이 추정 Python 모듈 누락: {exc}")
	except Exception as exc:
		return emit_error(f"Depth Anything V2 추론 실패: {exc}")


if __name__ == "__main__":
	sys.exit(main())
