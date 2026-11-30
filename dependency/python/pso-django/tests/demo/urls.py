from django.urls import include, path
from rest_framework import serializers
from rest_framework.response import Response
from rest_framework.views import APIView

from pso.problems import ProblemException
from pso_django.drf import Public, principal_of, require


class ReportIn(serializers.Serializer):
    title = serializers.CharField(min_length=1, max_length=80)
    amount = serializers.DecimalField(max_digits=12, decimal_places=2, coerce_to_string=True)


class Reports(APIView):
    def get_permissions(self):  # type: ignore[no-untyped-def]
        return [require("customers:read")()] if self.request.method == "GET" else [require("reports:write")()]

    def get(self, request):  # type: ignore[no-untyped-def]
        return Response([{"title": "daily", "by": principal_of(request).subject}])

    def post(self, request):  # type: ignore[no-untyped-def]
        s = ReportIn(data=request.data)
        s.is_valid(raise_exception=True)
        return Response(s.data, status=201)


class Echo(APIView):
    permission_classes = [require("customers:read")]

    def post(self, request):  # type: ignore[no-untyped-def]
        s = ReportIn(data=request.data)
        s.is_valid(raise_exception=True)
        return Response(s.data, status=201)


class Missing(APIView):
    def get(self, request, rid):  # type: ignore[no-untyped-def]
        raise ProblemException("not_found", f"report {rid} does not exist")


class Status(APIView):
    permission_classes = [Public]

    def get(self, request):  # type: ignore[no-untyped-def]
        return Response({"ok": True})


class Crash(APIView):
    permission_classes = [Public]

    def get(self, request):  # type: ignore[no-untyped-def]
        raise RuntimeError("password=hunter2")


urlpatterns = [
    path("", include("pso_django.urls")),
    path("reports/reports", Reports.as_view()),
    path("reports/echo", Echo.as_view()),
    path("reports/reports/<str:rid>", Missing.as_view()),
    path("reports/status", Status.as_view()),
    path("reports/crash", Crash.as_view()),
]
handler404 = "pso_django.views.not_found"
handler500 = "pso_django.views.server_error"
