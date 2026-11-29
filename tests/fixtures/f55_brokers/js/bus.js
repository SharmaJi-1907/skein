// an in-process emitter: no broker library here
function relay(em) {
  em.publish("alerts");
  em.on("order_ready", () => {});
}
module.exports = { relay };
