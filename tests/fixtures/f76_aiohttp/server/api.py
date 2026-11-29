from aiohttp import web


async def handle_models(request):
    return web.json_response([])


async def handle_upload(request):
    return web.Response(text="ok")


async def handle_ws(request):
    return web.Response(text="ws")


async def init_api(app: web.Application):
    app.router.add_get("/models", handle_models)
    app.router.add_post("/upload", handle_upload)
    app.router.add_route("*", "/ws", handle_ws)
