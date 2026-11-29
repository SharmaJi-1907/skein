const express = require("express");
const app = express();

function listItems(req, res) { res.json([]); }
function createItem(req, res) { res.status(201).end(); }

app.get("/api/items", listItems);
app.post("/api/items", createItem);
app.listen(3000);
