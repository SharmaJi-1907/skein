from fastapi import FastAPI

app = FastAPI()


@app.post("/api/frames")
def receive_frame(score: float):
    return {"ok": True}


@app.get("/api/robot/{robot_id}/status")
def status(robot_id: int):
    return {"id": robot_id}


@app.get("/api/unused")
def unused():
    return {}
