import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { captureInvite } from "./invite";
import { applyTheme, savedTheme } from "./theme";
import "./styles.css";

captureInvite();
applyTheme(savedTheme());
createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
