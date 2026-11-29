import typing as t

from click import Group


class Cli(Group):
    pass


def make() -> t.Any:
    return Cli.from_settings()


def use(cli: Cli):
    return cli.list_commands()


class Release:
    objects = None


def latest():
    return Release.objects.first()
