import { createMainController } from "../controllers/main.controller.js";
export function registerRoutes(app) { return createMainController(app); }
