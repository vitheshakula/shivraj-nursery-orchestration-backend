import { Body, Controller, Get, Param, Patch } from "@nestjs/common";
import { Role } from "@prisma/client";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import { UpdateEnquiryDto } from "./dto/update-enquiry.dto";
import { EnquiriesService } from "./enquiries.service";

@Controller("admin/enquiries")
@Roles(Role.ADMIN, Role.MANAGER)
export class AdminEnquiriesController {
  constructor(private readonly enquiriesService: EnquiriesService) {}

  @Get()
  list() {
    return this.enquiriesService.list();
  }

  @Get("assignees")
  listAssignees() {
    return this.enquiriesService.listAssignees();
  }

  @Get(":id")
  findOne(@Param("id") id: string) {
    return this.enquiriesService.findOne(id);
  }

  @Patch(":id")
  update(
    @Param("id") id: string,
    @Body() dto: UpdateEnquiryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.enquiriesService.update(id, dto, actor.id);
  }
}
