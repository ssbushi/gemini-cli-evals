import os
import json
import secrets
import sys
import requests


def get_id():
    return secrets.token_hex(16)


def main():
    DUMMY_TOP = {
        "spanId": "abc",
        "traceId": "123",
        "startTime": 1,
        "endTime": 100,
        "attributes": {},
        "displayName": "gemini-cli",
        "instrumentationLibrary": {"name": "genkit-tracer", "version": "v1"},
        "spanKind": "INTERNAL",
    }

    trace_dir = ".genkit/traces"
    print(f"Looking for traces in {os.path.abspath(trace_dir)}")
    if not os.path.isdir(trace_dir):
        print(f"Error: Trace directory not found at {trace_dir}")
        exit(1)

    if not os.listdir(trace_dir):
        print("Trace directory is empty, nothing to export.")
        exit(0)

    top_trace_id = get_id()
    top_span_id = get_id()

    synth_trace = {}

    print(f"Creating trace id: {top_trace_id}")
    synth_trace["traceId"] = top_trace_id
    synth_spans = {}

    startTime = float("inf")
    endTime = float(0)

    for filename in os.listdir(trace_dir):
        filepath = os.path.join(trace_dir, filename)
        if os.path.isfile(filepath):
            print(f"Processing trace file: {filepath}")
            with open(filepath, "r") as f:
                try:
                    trace_data = json.load(f)
                except json.JSONDecodeError:
                    print(f"Warning: Skipping malformed JSON file: {filepath}")
                    continue

                if "spans" not in trace_data:
                    print(f"Warning: Skipping trace file with no spans: {filepath}")
                    continue

                for span_key in trace_data.get("spans", {}):
                    span = trace_data["spans"][span_key]
                    if "spanId" not in span:
                        print(
                            f"Warning: Skipping span with missing spanId in {filepath}"
                        )
                        continue

                    span["traceId"] = top_trace_id

                    # Update times for dummy span
                    if "startTime" in span:
                        startTime = min(span.get("startTime", startTime), startTime)
                    if "endTime" in span:
                        endTime = max(span.get("endTime", endTime), endTime)

                    # Update parent to dummy span
                    if "parentSpanId" not in span:
                        span["parentSpanId"] = top_span_id
                    synth_spans[span["spanId"]] = span

    # Add dummy top span
    DUMMY_TOP["spanId"] = top_span_id
    DUMMY_TOP["traceId"] = top_trace_id
    DUMMY_TOP["startTime"] = startTime
    DUMMY_TOP["endTime"] = endTime
    synth_spans[top_span_id] = DUMMY_TOP
    synth_trace["spans"] = synth_spans

    if len(sys.argv) < 2:
        print("Error: Telemetry endpoint not provided.")
        sys.exit(1)

    telemetry_endpoint = sys.argv[1]
    url = f"{telemetry_endpoint}/api/traces/"

    print(f"Posting trace to {url}")
    try:
        response = requests.post(url, json=synth_trace)
        print(response)
        response.raise_for_status()
        print("Trace posted successfully.")
    except requests.exceptions.RequestException as e:
        print(f"Error posting trace: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
