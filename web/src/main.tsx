import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { captureInvite } from "./invite";
import "./styles.css";

captureInvite();
createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
