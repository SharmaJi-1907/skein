const Redis = require("ioredis");
const { io } = require("socket.io-client");

const sub = new Redis();
const socket = io("http://localhost:5000");

function start() {
  sub.subscribe("alerts");
  socket.on("connect", () => {}); // reserved event: not a link
  socket.on("order_ready", show);
}

function show(o) {
  return o;
}
