from django.db import models


class Invoice(models.Model):
    total = models.IntegerField()

    class Meta:
        db_table = "billing_invoice"
