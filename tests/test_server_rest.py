import pytest
from httpx import ASGITransport, AsyncClient


@pytest.mark.asyncio
async def test_auto_toggle_flips_state():
    from server import app, engine
    engine.state.auto.enabled = False
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.post("/api/auto/toggle")
        assert r.status_code == 200
        assert r.json()["enabled"] is True
        r = await client.post("/api/auto/toggle")
        assert r.json()["enabled"] is False


@pytest.mark.asyncio
async def test_auto_config_updates_size_and_order_type():
    from server import app, engine
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.post(
            "/api/auto/config", json={"size": 8.5, "order_type": "GTC"},
        )
        assert r.status_code == 200
        body = r.json()
        assert body["size"] == 8.5
        assert body["order_type"] == "GTC"
        # Restore default for other tests
        await client.post("/api/auto/config", json={"size": 5.0, "order_type": "FAK"})


@pytest.mark.asyncio
async def test_manual_buy_rejects_when_clob_unauthenticated(monkeypatch):
    from server import app, engine
    monkeypatch.setattr("server.STRAT_PAPER_MODE", False, raising=False)
    monkeypatch.setattr("config.STRAT_PAPER_MODE", False, raising=False)
    engine._clob = None
    engine.state.auto.busy = False
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.post(
            "/api/manual/buy",
            json={"direction": "UP", "size_usd": 5.0, "order_type": "FAK"},
        )
    assert r.status_code == 503
