const fs = require("fs");

function save(data) {
  fs.writeFileSync("data.json", data);
}
module.exports = { save };
