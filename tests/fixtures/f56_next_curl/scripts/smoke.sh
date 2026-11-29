#!/bin/sh
curl -s http://localhost:3000/api/items/7
curl -X DELETE http://localhost:3000/api/items/7
curl -X POST http://localhost:3000/api/items/7   # near miss: no POST handler
curl "http://localhost:3000/api/items/$ID"        # built at runtime
