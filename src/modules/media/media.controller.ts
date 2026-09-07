import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from "@nestjs/common";
import { Role } from "@prisma/client";
import { Roles } from "../auth/decorators/roles.decorator";
import { CreateMediaUploadDto } from "./dto/create-media-upload.dto";
import { FinalizeMediaDto } from "./dto/finalize-media.dto";
import { UpdateMediaDto } from "./dto/update-media.dto";
import { MediaService } from "./media.service";

@Controller("admin/media")
@Roles(Role.ADMIN, Role.MANAGER)
export class MediaController {
  constructor(private readonly mediaService: MediaService) {}

  @Post("uploads")
  requestUpload(@Body() dto: CreateMediaUploadDto) {
    return this.mediaService.requestUpload(dto);
  }

  @Post()
  finalize(@Body() dto: FinalizeMediaDto) {
    return this.mediaService.finalize(dto);
  }

  @Get()
  list() {
    return this.mediaService.list();
  }

  @Get(":id")
  findOne(@Param("id", ParseUUIDPipe) id: string) {
    return this.mediaService.findOne(id);
  }

  @Patch(":id")
  update(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdateMediaDto,
  ) {
    return this.mediaService.update(id, dto);
  }

  @Delete(":id")
  delete(@Param("id", ParseUUIDPipe) id: string) {
    return this.mediaService.delete(id);
  }
}
