import React from "react";
import { makeService, UserService } from "./services/userService";
import { audit } from "./util/audit";

type Props = { service: UserService; id: string };

export function UserCard({ service, id }: Props) {
  const user = service.get(id);
  return <div onClick={() => audit("click", id)}>{user ? <Badge id={id} /> : null}</div>;
}

function Badge(props: { id: string }) {
  return <span>{props.id}</span>;
}

export function App() {
  const svc = makeService();
  return <UserCard service={svc} id="1" />;
}

export class Panel extends React.Component<Props> {
  render() {
    return <UserCard service={this.props.service} id="2" />;
  }
}
