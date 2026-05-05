"""Regression test for the Pyth silent-stall bug.

Background: `_worker_pyth` in engine.py consumes an SSE stream from Pyth
Hermes via `httpx.AsyncClient.stream(..., timeout=httpx.Timeout(read=N))`.
The worker relies on httpx raising `ReadTimeout` after N seconds of
silence on the wrapped TCP socket, so its outer `except Exception` block
can flip the connection flag and reconnect.

This test pins the contract we depend on: when a server delivers some
SSE bytes then stalls (keeps the socket open without writing more),
`httpx.Timeout(read=N)` causes `aiter_lines()` to raise `ReadTimeout`
within ~N seconds. If a future httpx upgrade ever changes that, this
test fails loudly instead of silently regressing the worker into the
"hangs forever" bug we hit on 2026-05-05.
"""
from __future__ import annotations

import asyncio
import time

import httpx
import pytest


async def _stalled_sse_server(port: int, ready: asyncio.Event,
                              stop: asyncio.Event) -> None:
    async def handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        # Drain request line + headers
        while True:
            line = await reader.readline()
            if line in (b"\r\n", b""):
                break
        # Send response headers
        writer.write(b"HTTP/1.1 200 OK\r\n"
                     b"Content-Type: text/event-stream\r\n"
                     b"Cache-Control: no-cache\r\n"
                     b"Connection: keep-alive\r\n\r\n")
        # Three SSE chunks with brief gaps so the client sees distinct reads
        for i in range(3):
            writer.write(f"data: hello {i}\n\n".encode())
            await writer.drain()
            await asyncio.sleep(0.05)
        # STALL: hold the connection open, wait on the stop event so test
        # teardown can release the handler immediately instead of waiting
        # out a long sleep.
        try:
            await stop.wait()
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass

    server = await asyncio.start_server(handler, "127.0.0.1", port)
    ready.set()
    async with server:
        await stop.wait()
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
async def test_httpx_read_timeout_fires_on_stalled_sse_stream():
    """The contract _worker_pyth depends on: httpx raises ReadTimeout
    after `read` seconds of socket silence during `aiter_lines()`.
    """
    port = 47892   # arbitrary unused port
    ready = asyncio.Event()
    stop  = asyncio.Event()
    server_task = asyncio.create_task(_stalled_sse_server(port, ready, stop))
    try:
        await asyncio.wait_for(ready.wait(), timeout=2.0)

        url = f"http://127.0.0.1:{port}/"
        start = time.monotonic()
        lines: list[str] = []
        with pytest.raises(httpx.ReadTimeout):
            async with httpx.AsyncClient(timeout=None) as c:
                async with c.stream(
                    "GET", url,
                    timeout=httpx.Timeout(connect=5, read=2, write=5, pool=5),
                ) as resp:
                    async for line in resp.aiter_lines():
                        lines.append(line)
        elapsed = time.monotonic() - start

        # Three SSE 'data:' lines + three empty separators = 6 lines.
        assert len(lines) >= 3, f"expected ≥3 lines before stall, got {len(lines)}"
        # Read timeout should fire close to read=2; allow generous slack
        # for slow CI / event-loop scheduling.
        assert 1.5 <= elapsed <= 6.0, f"expected ~2s elapsed, got {elapsed:.2f}s"
    finally:
        stop.set()
        try:
            await asyncio.wait_for(server_task, timeout=2.0)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            server_task.cancel()
