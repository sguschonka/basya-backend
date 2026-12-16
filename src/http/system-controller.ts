import { Controller, Get } from "@nestjs/common";
import { openapi } from "./openapi.js";

@Controller()
export class SystemController {
  @Get("health")
  health() {
    return { status: "ok" };
  }

  @Get("openapi.json")
  documentation() {
    return openapi;
  }
}
