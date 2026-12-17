// The Listen Page's entry point: its styles, and the page drawn into #root.
import "../shared/styles.css";
import { mountListenPage } from "./ListenPage";

mountListenPage(document.getElementById("root")!);
