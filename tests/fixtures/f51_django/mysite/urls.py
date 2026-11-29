from django.urls import include, path
from blog import views as blog_views

urlpatterns = [
    path("blog/", include("blog.urls")),
    path("about/", blog_views.about, name="about"),
]
