import "../index.css";

import { mountClientRoot } from "../mountClientRoot";
import { App } from "./App";

mountClientRoot(document.getElementById("root")!, App, "goal_app");
