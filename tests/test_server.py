import asyncio

import pytest
from httpx import ASGITransport, AsyncClient


@pytest.mark.asyncio
async def test_health_endpoint_returns_ok():
    from server import app, engine
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert "uptime_seconds" in body


@pytest.mark.asyncio
async def test_root_returns_404_when_dist_missing(tmp_path, monkeypatch):
    """When web/dist/ is absent the API still works; root path 404s."""
    # Test under default cwd; if web/dist/ exists this test is skipped.
    import os
    if os.path.isdir("web/dist"):
        pytest.skip("web/dist exists — skipping dist-missing test")
    from server import app
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.get("/")
    assert r.status_code == 404
