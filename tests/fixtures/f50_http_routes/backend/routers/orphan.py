from fastapi import APIRouter

# never included by any app: its full path is unknown, so it is never matched
router = APIRouter(prefix="/orphan")


@router.get("/ping")
def ping():
    return {}
