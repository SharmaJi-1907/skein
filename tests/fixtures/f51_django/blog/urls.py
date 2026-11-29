from django.urls import path, re_path
from . import views

urlpatterns = [
    path("", views.index, name="index"),
    path("post/<int:pk>/", views.detail, name="detail"),
    path("archive/", views.ArchiveView.as_view(), name="archive"),
    re_path(r"^feed/(?P<fmt>\w+)/$", views.feed),
]
