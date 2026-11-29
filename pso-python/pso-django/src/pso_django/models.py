"""PSO's own table: the transactional outbox (``pso_outbox``, the same table the Spring starter uses)."""

from __future__ import annotations

from django.db import models


class OutboxEvent(models.Model):
    id = models.CharField(primary_key=True, max_length=128)
    channel = models.CharField(max_length=100)
    event_key = models.CharField(max_length=256, null=True)
    envelope = models.TextField()
    created_at = models.DateTimeField()
    attempts = models.IntegerField(default=0)
    next_attempt_at = models.DateTimeField()
    last_error = models.CharField(max_length=200, null=True)
    published_at = models.DateTimeField(null=True)
    failed_at = models.DateTimeField(null=True)

    class Meta:
        db_table = "pso_outbox"
        indexes = [models.Index(fields=["next_attempt_at"], name="pso_outbox_pending", condition=models.Q(published_at__isnull=True, failed_at__isnull=True))]
