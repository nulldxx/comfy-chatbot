# Runs Python written by a model in an LLM chat. See ADR/llm-run-python.md.
# The isolation is in how it is started: the python-sandbox service in docker-compose.yml.
FROM python:3.13-slim

COPY requirements.txt /app/
RUN pip install --no-cache-dir --only-binary=:all: -r /app/requirements.txt

# Every run starts clean, and matplotlib takes seconds to list the fonts. runner.py copies this.
RUN MPLCONFIGDIR=/opt/matplotlib python -c "import matplotlib.font_manager" \
    && echo "savefig.bbox: tight" > /opt/matplotlib/matplotlibrc \
    && chmod -R a+rX /opt/matplotlib

COPY supervisor.py runner.py /app/

# Root, but with no capabilities beyond changing user. The model's code runs as nobody.
CMD ["python", "-I", "-B", "/app/supervisor.py"]
