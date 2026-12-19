from __future__ import annotations

from fastapi.testclient import TestClient
from tests.conftest import register_user


def test_user_registration_login_and_project_lifecycle(client: TestClient) -> None:
    token, user = register_user(client)
    headers = {"Authorization": f"Bearer {token}"}

    me_resp = client.get("/v1/auth/me", headers=headers)
    assert me_resp.status_code == 200
    assert me_resp.json()["email"] == user["email"]

    login_resp = client.post(
        "/v1/auth/login",
        json={"email": user["email"], "password": "StrongPassword123!"},
    )
    assert login_resp.status_code == 200
    assert login_resp.json()["access_token"]

    # Create project
    proj_resp = client.post(
        "/v1/projects",
        headers=headers,
        json={"name": "Voice Support App"},
    )
    assert proj_resp.status_code == 201, proj_resp.text
    project = proj_resp.json()
    project_id = project["id"]
    assert project["app_id"].startswith("yvid_app_")

    # Rotate credentials
    rot_resp = client.post(
        f"/v1/projects/{project_id}/credentials/rotate",
        headers=headers,
    )
    assert rot_resp.status_code == 200
    assert rot_resp.json()["app_secret"].startswith("yvid_sec_")

    # Create API key
    key_resp = client.post(
        f"/v1/projects/{project_id}/api-keys",
        headers=headers,
        json={"name": "backend-prod"},
    )
    assert key_resp.status_code == 201
    key_data = key_resp.json()
    raw_api_key = key_data["api_key"]
    key_id = key_data["id"]
    assert raw_api_key.startswith("yvid_live_")

    # Authenticate using API key
    list_via_key = client.get("/v1/projects", headers={"X-API-Key": raw_api_key})
    assert list_via_key.status_code == 200
    assert len(list_via_key.json()) == 1
    assert list_via_key.json()[0]["id"] == project_id

    # Revoke API key
    rev_resp = client.delete(f"/v1/projects/{project_id}/api-keys/{key_id}", headers=headers)
    assert rev_resp.status_code == 200
    assert rev_resp.json()["status"] == "revoked"

    # Revoked API key must be rejected
    rejected = client.get("/v1/projects", headers={"X-API-Key": raw_api_key})
    assert rejected.status_code == 401

    # Usage endpoint works
    usage_resp = client.get(f"/v1/projects/{project_id}/usage", headers=headers)
    assert usage_resp.status_code == 200
    assert usage_resp.json()["project_id"] == project_id
