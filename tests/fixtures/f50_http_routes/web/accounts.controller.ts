import { Controller, Get, Post } from "@nestjs/common";

@Controller("accounts")
export class AccountsController {
  @Get(":id")
  findOne() {
    return {};
  }

  @Post()
  create() {
    return {};
  }
}
