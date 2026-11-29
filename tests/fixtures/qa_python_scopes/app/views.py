from pkg.globals import Release


def newest():
    return Release.objects.first()
