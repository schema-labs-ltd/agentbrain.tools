# Monitoring: metrics and alarms from the app's structured logs (src/core/log.ts),
# emailed through SNS, plus saved CloudWatch Logs Insights queries.
#
# Sized to stay inside the CloudWatch free tier (10 custom metrics, 10 alarms,
# 5 GB of log ingestion a month; SNS email free up to 1,000 a month).

locals {
  metric_namespace = "AgentBrain"

  # Metric name => CloudWatch Logs filter pattern. `svc` is set on every app
  # entry, so Caddy's JSON lines in the same group never match by accident.
  log_metrics = {
    Requests     = "{ $.svc = \"agentbrain\" && $.msg = \"request\" }"
    ServerErrors = "{ $.svc = \"agentbrain\" && $.level = \"error\" }"
    AuthFailures = "{ $.svc = \"agentbrain\" && $.security = \"auth_failed\" }"
    Forbidden    = "{ $.svc = \"agentbrain\" && $.security = \"forbidden\" }"
    Throttled    = "{ $.svc = \"agentbrain\" && $.security = \"throttled\" }"
    Probes       = "{ $.svc = \"agentbrain\" && $.security = \"probe\" }"
    # Caddy could not reach the app (down, restarting or hung).
    ProxyErrors = "{ $.logger = \"http.log.error*\" }"
  }

  # Alarm => metric, threshold (sum over 5 minutes) and what it means.
  log_alarms = {
    "server-errors" = { metric = "ServerErrors", threshold = 1, about = "The app logged an error (a failed request, crash, or failed background job). Run the 'Recent errors' saved query." }
    "auth-failures" = { metric = "AuthFailures", threshold = 20, about = "Many failed sign-ins, bad tokens, bad API keys or guessed OAuth codes: possible credential guessing. Run 'Security events by address'." }
    "throttled"     = { metric = "Throttled", threshold = 10, about = "Sign-in lockouts are firing: someone keeps failing to sign in. Run 'Security events by address'." }
    "probes"        = { metric = "Probes", threshold = 300, about = "A heavy vulnerability scan (requests for .php, .env, wp-admin and so on). Usually harmless; check 'Security events by address'." }
    "traffic-spike" = { metric = "Requests", threshold = 3000, about = "More than 10 requests a second for 5 minutes: unusual traffic or a flood. Run 'Traffic by status'." }
    "proxy-errors"  = { metric = "ProxyErrors", threshold = 5, about = "Caddy could not reach the app: it may be down or restarting. Check 'Proxy errors' and the agentbrain-app service." }
  }
}

resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
}

# The address lives outside this public repository, in a plain SSM parameter
# (outside /agentbrain/production/, so the app never loads it). Change it with:
#   aws ssm put-parameter --region eu-west-2 --type String --overwrite \
#     --name /agentbrain/alert-email --value 'someone@example.com'
# then re-run Deploy. The new address must confirm AWS's subscription email.
data "aws_ssm_parameter" "alert_email" {
  name = "/agentbrain/alert-email"
}

resource "aws_sns_topic_subscription" "alert_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = data.aws_ssm_parameter.alert_email.insecure_value
}

resource "aws_cloudwatch_log_metric_filter" "app" {
  for_each       = local.log_metrics
  name           = "${local.name}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = each.value
  metric_transformation {
    name      = each.key
    namespace = local.metric_namespace
    value     = "1"
    unit      = "Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "logs" {
  for_each            = local.log_alarms
  alarm_name          = "${local.name}-${each.key}"
  alarm_description   = each.value.about
  namespace           = local.metric_namespace
  metric_name         = each.value.metric
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = each.value.threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
  depends_on          = [aws_cloudwatch_log_metric_filter.app]
}

# The instance or its hardware stopped answering EC2's checks. A failed system
# check (AWS hardware) also triggers an automatic recovery onto new hardware.
resource "aws_cloudwatch_metric_alarm" "instance_status" {
  alarm_name          = "${local.name}-instance-status"
  alarm_description   = "The EC2 instance failed a status check: the site is probably down. A system-check failure recovers the instance automatically."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed"
  dimensions          = { InstanceId = aws_instance.host.id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "instance_recover" {
  alarm_name          = "${local.name}-instance-recover"
  alarm_description   = "Recover the instance onto new hardware when AWS's system status check fails."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_System"
  dimensions          = { InstanceId = aws_instance.host.id }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  alarm_actions       = ["arn:aws:automate:${var.region}:ec2:recover", aws_sns_topic.alerts.arn]
}

# ---- Saved Logs Insights queries (CloudWatch > Logs Insights > Saved queries)

resource "aws_cloudwatch_query_definition" "security_by_ip" {
  name            = "agentbrain/Security events by address"
  log_group_names = [aws_cloudwatch_log_group.app.name]
  query_string    = <<-EOT
    fields @timestamp, ip, security, method, path, status, ua
    | filter svc = "agentbrain" and ispresent(security)
    | stats count(*) as events, earliest(@timestamp) as first, latest(@timestamp) as last by ip, security
    | sort events desc
    | limit 50
  EOT
}

resource "aws_cloudwatch_query_definition" "recent_errors" {
  name            = "agentbrain/Recent errors"
  log_group_names = [aws_cloudwatch_log_group.app.name]
  query_string    = <<-EOT
    fields @timestamp, msg, method, path, status, error.message, error.stack
    | filter svc = "agentbrain" and level = "error"
    | sort @timestamp desc
    | limit 100
  EOT
}

resource "aws_cloudwatch_query_definition" "traffic_by_status" {
  name            = "agentbrain/Traffic by status"
  log_group_names = [aws_cloudwatch_log_group.app.name]
  query_string    = <<-EOT
    filter svc = "agentbrain" and msg = "request"
    | stats count(*) as requests by bin(5m) as period, status
    | sort period desc
  EOT
}

resource "aws_cloudwatch_query_definition" "slowest_paths" {
  name            = "agentbrain/Slowest paths"
  log_group_names = [aws_cloudwatch_log_group.app.name]
  query_string    = <<-EOT
    filter svc = "agentbrain" and msg = "request"
    | stats count(*) as requests, avg(ms) as avg_ms, pct(ms, 95) as p95_ms, max(ms) as max_ms by method, path
    | sort p95_ms desc
    | limit 50
  EOT
}

resource "aws_cloudwatch_query_definition" "proxy_errors" {
  name            = "agentbrain/Proxy errors"
  log_group_names = [aws_cloudwatch_log_group.app.name]
  query_string    = <<-EOT
    fields @timestamp, msg, request.method, request.uri, error
    | filter logger like /^http.log.error/
    | sort @timestamp desc
    | limit 100
  EOT
}
