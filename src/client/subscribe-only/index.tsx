import "../index.css";

import { mountClientRoot } from "../mountClientRoot";
import { SubscribeOnlyApp } from "./SubscribeOnlyApp";

mountClientRoot(
  document.getElementById("root")!,
  SubscribeOnlyApp,
  "subscribe_only_app",
);
