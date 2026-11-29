const express = require("express");
const usersRouter = require("./routes/users");

const app = express();
app.use("/api/users", usersRouter);
app.get("/status", status);

function status(req, res) {
  res.send("ok");
}
