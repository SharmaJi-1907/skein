export type UserId = string;

export enum Role {
  Admin,
  Member,
}

export class User {
  constructor(public id: UserId, public role: Role) {}
  isAdmin(): boolean {
    return this.role === Role.Admin;
  }
}
