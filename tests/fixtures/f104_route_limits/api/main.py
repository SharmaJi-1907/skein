import os
from fastapi import FastAPI
from . import orders

app = FastAPI()
app.include_router(orders.router, prefix=os.environ["API_PREFIX"])


@app.get("/health")
def health():
    return {"ok": True}
