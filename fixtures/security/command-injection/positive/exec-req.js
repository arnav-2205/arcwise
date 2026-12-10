const cp = require('node:child_process');

module.exports = (req, res) => {
  const out = cp.execSync(`tar czf out.tgz ${req.query.dir}`);
  res.send(out);
};
