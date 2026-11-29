import unittest


def AlterTable(name):
    return name


class Base(unittest.TestCase):
    pass


class Child(Base):
    def test_x(self):
        self.assertEqual(1, 1)
