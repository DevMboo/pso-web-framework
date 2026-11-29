from conftest import token

BASE = "{{prefix}}/products"


def auth(*scopes: str) -> dict[str, str]:
    return {"authorization": f"Bearer {token(*scopes)}"}


def test_crud_lifecycle(client) -> None:  # type: ignore[no-untyped-def]
    r = client.post(BASE, json={"sku": "KB-100", "name": " Keyboard ", "price": "49.90"}, headers=auth("products:write"))
    assert r.status_code == 201, r.text
    p = r.json()
    assert p["name"] == "Keyboard" and p["price"] == "49.90" and p["active"] is True and p["createdAt"].endswith("Z") and "version" not in p
    assert r.headers["location"].endswith(f"/products/{p['id']}")
    dup = client.post(BASE, json={"sku": "KB-100", "name": "Other", "price": "1.00"}, headers=auth("products:write"))
    assert dup.status_code == 409 and dup.json()["code"] == "PSO_HTTP_CONFLICT"
    page = client.get(f"{BASE}?name=keyb&size=10", headers=auth("products:read")).json()
    assert page["totalItems"] == 1 and page["items"][0]["sku"] == "KB-100"
    put = client.put(f"{BASE}/{p['id']}", json={"sku": "KB-100", "name": "Keyboard 2", "price": "59.00", "active": False}, headers=auth("products:write"))
    assert put.json()["price"] == "59.00" and put.json()["active"] is False
    assert client.delete(f"{BASE}/{p['id']}", headers=auth("products:write")).status_code == 204
    assert client.get(f"{BASE}/{p['id']}", headers=auth("products:read")).status_code == 404


def test_security_and_validation_speak_the_problem_standard(client) -> None:  # type: ignore[no-untyped-def]
    r = client.get(BASE)
    assert r.status_code == 401 and r.headers["content-type"] == "application/problem+json"
    assert client.post(BASE, json={}, headers=auth("products:read")).status_code == 403
    r = client.post(BASE, json={"sku": "x", "name": "", "price": "-1"}, headers=auth("products:write"))
    b = r.json()
    assert r.status_code == 400 and b["code"] == "PSO_VALIDATION_FAILED" and {e["field"] for e in b["errors"]} == {"sku", "name", "price"}
    r = client.get(f"{BASE}?sort=version", headers=auth("products:read"))
    assert r.status_code == 400 and r.json()["detail"].startswith("sort must be one of")
