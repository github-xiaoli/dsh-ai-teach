"""Synthesize one edge-tts utterance to an MP3 file.

Usage: python edge_tts_synth.py <voice> <rate> <outfile>
The text is read from stdin as UTF-8.
"""
import asyncio
import sys

import edge_tts


async def main() -> None:
    voice, rate, out = sys.argv[1], sys.argv[2], sys.argv[3]
    text = sys.stdin.buffer.read().decode("utf-8", errors="replace").strip()
    if not text:
        raise SystemExit("empty text")
    kwargs = {}
    if rate:
        kwargs["rate"] = rate
    communicate = edge_tts.Communicate(text, voice, **kwargs)
    await communicate.save(out)


if __name__ == "__main__":
    asyncio.run(main())
