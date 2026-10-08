FROM grafana/grafana:13.2.0

COPY grafana/grafana.ini /etc/grafana/grafana.ini
COPY grafana/provisioning/datasources.yml /etc/grafana/provisioning/datasources/datasources.yml
COPY grafana/provisioning/dashboards.yml /etc/grafana/provisioning/dashboards/dashboards.yml
COPY grafana/dashboards /var/lib/grafana/dashboards
