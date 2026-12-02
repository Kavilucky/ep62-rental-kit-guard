#!/usr/bin/env python3
"""Шлюз резкости и света (эпизод 62, пример). Маленький HTTP-сервис: принимает JPEG/PNG в теле POST /measure
и возвращает JSON {"sharp": ..., "light": ...} ДО обращения к vision-модели.

sharp: дисперсия лапласиана по яркости (больше = чётче). light: средняя яркость 0..255.
Кадр сводится к ширине 640 px, чтобы значения не зависели от размера снимка.
Пороги подбираются на ваших кейсах: у Telegram фото уже пережато, абсолютные числа нужно проверить на своих снимках.
Запуск: python gate.py  (порт GATE_PORT, по умолчанию 8080). Нужен Pillow.
"""
import io
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

from PIL import Image, ImageFilter, ImageStat

LAPLACIAN = ImageFilter.Kernel((3, 3), (0, 1, 0, 1, -4, 1, 0, 1, 0), scale=1, offset=128)
MAX_BYTES = 20 * 1024 * 1024


def measure(data: bytes) -> dict:
    img = Image.open(io.BytesIO(data))
    img.load()
    g = img.convert("L")
    if g.width > 640:
        g = g.resize((640, max(1, round(g.height * 640 / g.width))), Image.LANCZOS)
    light = ImageStat.Stat(g).mean[0]
    sharp = ImageStat.Stat(g.filter(LAPLACIAN)).var[0]
    return {"sharp": round(sharp, 2), "light": round(light, 2)}


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body):
        raw = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        self._send(200, {"ok": True}) if self.path == "/health" else self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/measure":
            return self._send(404, {"error": "not found"})
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_BYTES:
            return self._send(400, {"error": "empty or too large"})
        try:
            self._send(200, measure(self.rfile.read(n)))
        except Exception as e:  # битый файл: сообщаем, не падаем
            self._send(422, {"error": "not an image: " + type(e).__name__})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    HTTPServer(("0.0.0.0", int(os.environ.get("GATE_PORT", "8080"))), Handler).serve_forever()
