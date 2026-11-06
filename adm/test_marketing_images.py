import base64
import json
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import Mock, patch

from django.test import SimpleTestCase
from PIL import Image

from adm.views import _generate_campaign_image
from CuentasMexico.ai.exceptions import AIProviderError
from CuentasMexico.ai.openai_provider import OpenAIProvider
from CuentasMexico.ai.types import ImageResult


class MarketingImageTests(SimpleTestCase):
    def setUp(self):
        self.campaign = SimpleNamespace(
            id=28, channel='whatsapp', image_prompt='Una oferta',
            audience_filters={'other': 'preserved'}, creative_image=Mock(), save=Mock(),
        )
        self.client_patch = patch('adm.views.AIClient.from_provider_name')
        self.factory = self.client_patch.start()
        self.addCleanup(self.client_patch.stop)
        self.model_patch = patch('adm.views.get_model_for_task', return_value='gpt-image-1-mini')
        self.model = self.model_patch.start()
        self.addCleanup(self.model_patch.stop)

    def test_generates_with_configured_openai_model_and_saves_square_png(self):
        image = BytesIO()
        Image.new('RGB', (120, 80), 'blue').save(image, format='PNG')
        self.factory.return_value.generate_image.return_value = ImageResult(
            images_base64=[base64.b64encode(image.getvalue()).decode()],
        )
        with patch.dict('os.environ', {'AI_MARKETING_IMAGE_TIMEOUT_SECONDS': '120'}):
            result = _generate_campaign_image(self.campaign)
        self.factory.assert_called_once_with('openai', timeout=120)
        self.model.assert_called_once_with('image', provider='openai')
        self.factory.return_value.generate_image.assert_called_once_with(
            prompt=self.campaign.image_prompt, model='gpt-image-1-mini', size='1024x1024',
        )
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['provider'], 'openai')
        self.assertEqual(result['model'], 'gpt-image-1-mini')
        saved_file = self.campaign.creative_image.save.call_args.args[1]
        with Image.open(saved_file) as saved_image:
            self.assertEqual(saved_image.width, saved_image.height)
            self.assertEqual(saved_image.format, 'PNG')
        self.assertEqual(self.campaign.audience_filters['other'], 'preserved')
        self.assertEqual(self.campaign.audience_filters['image_generation_response'], result)
        self.campaign.save.assert_called_once()

    def test_empty_response_preserves_previous_image(self):
        self.factory.return_value.generate_image.return_value = ImageResult()
        result = _generate_campaign_image(self.campaign)
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['provider'], 'openai')
        self.campaign.creative_image.save.assert_not_called()

    def test_missing_key_records_failure_without_replacing_previous_image(self):
        self.factory.side_effect = AIProviderError('OPENAI_API_KEY is required')
        result = _generate_campaign_image(self.campaign)
        self.assertEqual(result['status'], 'failed')
        self.assertIn('OPENAI_API_KEY', result['message'])
        self.campaign.creative_image.save.assert_not_called()

    def test_other_channels_do_not_request_image(self):
        self.campaign.channel = 'sms'
        result = _generate_campaign_image(self.campaign)
        self.assertEqual(result['status'], 'not_requested')
        self.factory.assert_not_called()
        self.campaign.creative_image.save.assert_not_called()


class OpenAIImageRequestTests(SimpleTestCase):
    @patch('CuentasMexico.ai.openai_provider.requests.post')
    def test_gpt_image_request_omits_unsupported_response_format(self, post):
        post.return_value.ok = True
        post.return_value.json.return_value = {'data': [{'b64_json': 'image-data'}]}
        provider = OpenAIProvider(api_key='test-key', timeout=120)
        for model in ('gpt-image-1.5', 'gpt-image-1-mini', 'chatgpt-image-latest'):
            with self.subTest(model=model):
                result = provider.generate_image(prompt='Oferta', model=model, size='1024x1024')
                payload = json.loads(post.call_args.kwargs['data'])
                self.assertNotIn('response_format', payload)
                self.assertEqual(payload['size'], '1024x1024')
                self.assertEqual(result.images_base64, ['image-data'])
                self.assertEqual(post.call_args.args[0], 'https://api.openai.com/v1/images/generations')
                self.assertEqual(post.call_args.kwargs['headers']['Authorization'], 'Bearer test-key')

    @patch('CuentasMexico.ai.openai_provider.requests.post')
    def test_legacy_model_retains_base64_response_format(self, post):
        post.return_value.ok = True
        post.return_value.json.return_value = {'data': []}
        OpenAIProvider(api_key='test-key').generate_image(prompt='Oferta', model='dall-e-3')
        self.assertEqual(json.loads(post.call_args.kwargs['data'])['response_format'], 'b64_json')
