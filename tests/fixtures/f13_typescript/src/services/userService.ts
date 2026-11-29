// tsconfig paths (@core/*), typed fields, typed locals, constructor initialisers.
import { Repo, MemoryRepo } from "@core/repo";
import { User, Role } from "@core/user";
import { audit } from "../util/audit";

export class UserService {
  private readonly cache: Map<string, User> = new Map();
  constructor(private repo: Repo<User>) {}

  get(id: string): User | undefined {
    const u = this.repo.find(id);
    if (u && u.isAdmin()) audit("admin read", id);
    return u;
  }

  create(id: string): User {
    const user = new User(id, Role.Member);
    this.repo.save(user);
    this.cache.set(id, user);
    const checked: User = user;
    checked.isAdmin();
    return user;
  }
}

export function makeService(): UserService {
  const repo = new MemoryRepo<User>();
  return new UserService(repo);
}
