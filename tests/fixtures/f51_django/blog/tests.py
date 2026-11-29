from django.test import TestCase


class BlogTests(TestCase):
    def test_index(self):
        self.client.get("/blog/")

    def test_missing(self):
        self.client.get("/blog/nope/")  # no such route: an exit point
