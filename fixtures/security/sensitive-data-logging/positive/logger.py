import logging

logger = logging.getLogger(__name__)

def call(api_key):
    logger.debug(f"key={api_key}")
