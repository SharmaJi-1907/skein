// Decorators with literal arguments (NestJS style) and a parameter property used as a typed receiver.
import { UserService } from "../services/userService";

function Controller(prefix: string) {
  return (target: Function) => target;
}
function Get(path: string) {
  return (target: object, key: string) => key;
}

@Controller("/users")
export class UsersController {
  constructor(private readonly service: UserService) {}

  @Get("/:id")
  find(id: string) {
    return this.service.get(id);
  }
}
