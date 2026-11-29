from django.http import HttpResponse
from django.views import View
from .models import Post


def index(request):
    return HttpResponse("index")


def detail(request, pk):
    post = Post.objects.get(pk=pk)
    return HttpResponse(post.title)


def about(request):
    return HttpResponse("about")


def feed(request, fmt):
    return HttpResponse(fmt)


class ArchiveView(View):
    def get(self, request):
        return HttpResponse("archive")
