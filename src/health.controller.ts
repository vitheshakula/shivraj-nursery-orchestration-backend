import { Controller, Get, Logger, ServiceUnavailableException } from "@nestjs/common";
import { Public } from "./common/decorators/public.decorator";
import { PrismaService } from "./config/prisma.service";

const READINESS_TIMEOUT_MS = 2_000;

@Controller("health")
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Liveness: the process is up and serving HTTP. Deliberately touches no dependency. */
  @Public()
  @Get()
  getHealth() {
    return { status: "ok" };
  }

  /**
   * Readiness: the database answers a trivial query within a short deadline. Object storage is not probed
   * (it would cost a billable call per check); its failures surface on the operations that use it.
   * The response never says why it failed; the reason goes to the server log only.
   */
  @Public()
  @Get("ready")
  async getReadiness() {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.prisma.$queryRaw`SELECT 1`,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), READINESS_TIMEOUT_MS);
        }),
      ]);
      return { status: "ready" };
    } catch (error) {
      const reason = error instanceof Error && error.message === "timeout" ? "timeout" : "query failed";
      this.logger.error(`Readiness check failed: database ${reason}`);
      throw new ServiceUnavailableException("Service not ready");
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
