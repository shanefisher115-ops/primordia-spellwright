// pm2 deployment without Docker. Each service reads moneyplughub/growth/.env via Node's --env-file,
// with the growth folder as its working directory so the relative paths in .env resolve.
//
//   pm2 start deploy/ecosystem.config.cjs --only growth-intake     (from moneyplughub/growth)
//   pm2 start deploy/ecosystem.config.cjs                          (all three, once email and blog are configured)
//   pm2 logs growth-intake
const path = require("node:path");
const cwd = path.resolve(__dirname, "..");

const service = (name, script, extra = {}) => ({
  name,
  script,
  cwd,
  interpreter: "node",
  node_args: ["--env-file=.env", "--disable-warning=ExperimentalWarning"],
  autorestart: true,
  max_restarts: 10,          // a missing setting fails at start-up; don't spin forever on it
  min_uptime: "10s",
  restart_delay: 5000,
  max_memory_restart: "300M",
  time: true,
  ...extra,
});

module.exports = {
  apps: [
    service("growth-intake", "src/autonomousIntake.ts"),
    service("growth-funnel", "src/funnelOrchestrator.mjs"),
    service("growth-blog", "src/blogSyndicateWorker.ts"),
  ],
};
