// Opt in locally. Never add the probe to the normal moderator menu.
import { readFileSync, writeFileSync } from "node:fs";
const config = JSON.parse(
  readFileSync(new URL("../devvit.json", import.meta.url), "utf8"),
);
config.menu.items.push({
  label: "Sub Goal - Inspect Post Data",
  description: "Read one test post without modifying it",
  location: "subreddit",
  forUserType: "moderator",
  endpoint: "/internal/menu/post-data-probe",
});
config.forms.postDataProbe = "/internal/form/post-data-probe";
writeFileSync(
  new URL("../devvit.probe.json", import.meta.url),
  JSON.stringify(config, null, 2) + "\n",
);
console.log(
  "Ready for devvit playtest <test_subreddit> --config devvit.probe.json",
);
