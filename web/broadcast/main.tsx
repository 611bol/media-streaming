// The Broadcast Page's entry point: its styles, and the page drawn into #root.
import "../shared/styles.css";
import { mountBroadcastPage } from "./BroadcastPage";

mountBroadcastPage(document.getElementById("root")!);
