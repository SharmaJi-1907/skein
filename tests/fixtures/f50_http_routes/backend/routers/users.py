from fastapi import APIRouter

router = APIRouter()


@router.get("/users/me")
def me():
    return {}
